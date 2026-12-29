type RequestOptions = RequestInit & {
  body?: BodyInit | null;
  skipOrganizationContext?: boolean;
};

const ACTIVE_ORGANIZATION_STORAGE_KEY = 'polypbase.activeOrganizationId';
const inFlightGetRequests = new Map<string, Promise<unknown>>();
let organizationResourceController: AbortController | null = null;
const temperatureHistoryListeners = new Set<() => void>();

export function subscribeTemperatureHistoryChanges(
  listener: () => void,
): () => void {
  temperatureHistoryListeners.add(listener);
  return () => {
    temperatureHistoryListeners.delete(listener);
  };
}

export class ApiResourceCancelledError extends Error {
  constructor() {
    super('Organization resource context changed.');
    this.name = 'ApiResourceCancelledError';
  }
}

export function getOrganizationResourceSignal(): AbortSignal {
  organizationResourceController ??= new AbortController();
  return organizationResourceController.signal;
}

// Resource lifetimes are separate from App's request generations.
export async function apiGetResource(
  path: string,
  options: { signal?: AbortSignal; contextSignal?: AbortSignal } = {},
): Promise<string> {
  const contextSignal =
    options.contextSignal ?? getOrganizationResourceSignal();
  const controller = new AbortController();
  const signals = [contextSignal, options.signal].filter(
    (signal): signal is AbortSignal => Boolean(signal),
  );
  const abort = () => {
    const source = signals.find((signal) => signal.aborted);
    if (source) controller.abort(source.reason);
  };
  signals.forEach((signal) =>
    signal.addEventListener('abort', abort, { once: true }),
  );
  abort();
  const { signal } = controller;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });

  async function retrieve() {
    signal.throwIfAborted();
    const headers = buildRequestHeaders();
    if (!headers.has('X-Organization-Id')) {
      throw new ApiError(400, 'An active organization is required.');
    }
    const url = new URL(path, window.location.origin);
    if (url.origin !== window.location.origin) {
      throw new ApiError(
        400,
        'Organization resources must use the app origin.',
      );
    }
    const response = await fetch(path, {
      credentials: 'include',
      cache: 'no-store',
      headers,
      signal,
    });
    signal.throwIfAborted();
    const text = await response.text();
    signal.throwIfAborted();
    if (!response.ok)
      throw new ApiError(response.status, 'Resource retrieval failed.', text);
    return text;
  }

  try {
    return await Promise.race([retrieve(), aborted]);
  } finally {
    signals.forEach((source) => source.removeEventListener('abort', abort));
    signal.removeEventListener('abort', onAbort);
  }
}

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(status: number, message: string, data: unknown = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export function getStoredActiveOrganizationId(): number | null {
  const value = window.localStorage.getItem(ACTIVE_ORGANIZATION_STORAGE_KEY);
  if (!value) return null;
  const organizationId = Number(value);
  return Number.isInteger(organizationId) && organizationId > 0
    ? organizationId
    : null;
}

export function setActiveOrganizationContext(organizationId: number | null) {
  const previousOrganizationId = getStoredActiveOrganizationId();
  if (organizationId == null) {
    window.localStorage.removeItem(ACTIVE_ORGANIZATION_STORAGE_KEY);
  } else {
    window.localStorage.setItem(
      ACTIVE_ORGANIZATION_STORAGE_KEY,
      String(organizationId),
    );
  }
  if (previousOrganizationId !== organizationId) {
    // A return to this organization must not join a detail read from its old lifetime.
    const prefix = `${previousOrganizationId ?? 'none'}:`;
    for (const key of inFlightGetRequests.keys()) {
      if (
        key.startsWith(prefix) &&
        /^\/api\/boxes\/\d+\/$/.test(key.slice(prefix.length))
      ) {
        inFlightGetRequests.delete(key);
      }
    }
  }
  if (
    previousOrganizationId !== organizationId &&
    organizationResourceController
  ) {
    const previousController = organizationResourceController;
    organizationResourceController = new AbortController();
    previousController.abort(new ApiResourceCancelledError());
  }
}

export async function apiGet<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  if (!canShareGetRequest(options)) {
    return apiRequest<T>(path, options);
  }

  const organizationKey = options.skipOrganizationContext
    ? 'global'
    : String(getStoredActiveOrganizationId() ?? 'none');
  const requestKey = `${organizationKey}:${path}`;
  const existingRequest = inFlightGetRequests.get(requestKey);

  if (existingRequest) {
    return existingRequest as Promise<T>;
  }

  // Only remove our own entry: it may have been invalidated and replaced.
  const forget = () => {
    if (inFlightGetRequests.get(requestKey) === request)
      inFlightGetRequests.delete(requestKey);
  };
  const request: Promise<T> = apiRequest<T>(path, options).then(
    (data) => {
      forget();
      return data;
    },
    (error: unknown) => {
      forget();
      throw error;
    },
  );

  inFlightGetRequests.set(requestKey, request);
  return request;
}

/**
 * Stop sharing in-flight GETs of `path` (every organization unless scoped). Use after a
 * mutation: the next apiGet starts a fresh request instead of joining one that
 * captured the state before the mutation. Callers already awaiting the old
 * request keep their promise.
 */
export function invalidateInFlightGet(
  path: string,
  organizationId?: number | null,
) {
  if (organizationId !== undefined) {
    inFlightGetRequests.delete(`${organizationId ?? 'none'}:${path}`);
    return;
  }
  for (const key of [...inFlightGetRequests.keys()]) {
    if (key.slice(key.indexOf(':') + 1) === path)
      inFlightGetRequests.delete(key);
  }
}

export async function apiEnsureCsrfCookie(options: RequestOptions = {}) {
  return apiGet<{ detail: string }>('/api/auth/session/', options);
}

export async function apiPost<T>(
  path: string,
  payload: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const temperatureContext = /^\/api\/thermal-zones\/\d+\/temperature\/$/.test(
    path,
  )
    ? getOrganizationResourceSignal()
    : null;
  const result = await apiRequest<T>(path, {
    ...options,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRFToken': getCookie('csrftoken'),
    },
    body: JSON.stringify(payload),
  });
  // A successful aggregate write invalidates even empty chart coverage. Never
  // publish across an institution switch, or replay a write to refresh a read.
  if (temperatureContext && !temperatureContext.aborted) {
    for (const listener of temperatureHistoryListeners) listener();
  }
  return result;
}

export async function apiPatch<T>(
  path: string,
  payload: unknown,
  options: RequestOptions = {},
): Promise<T> {
  return apiRequest<T>(path, {
    ...options,
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRFToken': getCookie('csrftoken'),
    },
    body: JSON.stringify(payload),
  });
}

export async function apiPut<T>(
  path: string,
  payload: unknown,
  options: RequestOptions = {},
): Promise<T> {
  return apiRequest<T>(path, {
    ...options,
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRFToken': getCookie('csrftoken'),
    },
    body: JSON.stringify(payload),
  });
}

export async function apiPutBlob<T>(
  path: string,
  body: Blob,
  options: RequestOptions = {},
): Promise<T> {
  return apiRequest<T>(path, {
    ...options,
    method: 'PUT',
    headers: {
      'Content-Type': body.type,
      'X-CSRFToken': getCookie('csrftoken'),
    },
    body,
  });
}

export async function apiDelete<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  return apiRequest<T>(path, {
    ...options,
    method: 'DELETE',
    headers: {
      'X-CSRFToken': getCookie('csrftoken'),
    },
  });
}

export async function apiDownload(
  path: string,
  options: {
    signal?: AbortSignal;
    fileName?: string;
    isCurrent?: () => boolean;
  } = {},
): Promise<string> {
  const context = getOrganizationResourceSignal();
  context.throwIfAborted();
  options.signal?.throwIfAborted();
  const response = await fetch(path, {
    credentials: 'include',
    headers: buildRequestHeaders(),
    cache: 'no-store',
    signal: options.signal,
  });
  context.throwIfAborted();
  options.signal?.throwIfAborted();

  if (!response.ok) {
    const contentType = response.headers.get('content-type') ?? '';
    const data = contentType.includes('application/json')
      ? await response.json()
      : await response.text();
    const detail = getErrorDetail(data) ?? '';
    throw new ApiError(response.status, detail, data);
  }

  const blob = await response.blob();
  context.throwIfAborted();
  options.signal?.throwIfAborted();
  if (options.isCurrent && !options.isCurrent())
    throw new ApiResourceCancelledError();
  const disposition = response.headers.get('content-disposition');
  const fileName = disposition
    ? getDownloadFileName(disposition)
    : (options.fileName ?? getDownloadFileName(null));
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
  return fileName;
}

async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const response = await fetch(path, {
    credentials: 'include',
    ...options,
    headers: buildRequestHeaders(
      options.headers,
      options.skipOrganizationContext,
    ),
  });

  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? await response.json()
    : null;

  if (!response.ok) {
    const detail = getErrorDetail(data) ?? '';
    throw new ApiError(response.status, detail, data);
  }

  return data as T;
}

function buildRequestHeaders(
  input?: HeadersInit,
  skipOrganizationContext = false,
) {
  const headers = new Headers(input);
  const organizationId = getStoredActiveOrganizationId();

  if (!skipOrganizationContext && organizationId != null) {
    headers.set('X-Organization-Id', String(organizationId));
  }

  return headers;
}

function canShareGetRequest(options: RequestOptions) {
  return Object.keys(options).every((key) => key === 'skipOrganizationContext');
}

function getErrorDetail(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const detail = getErrorDetail(item);
      if (detail) return detail;
    }
    return null;
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;

    for (const key of ['detail', 'error']) {
      const detail = getErrorDetail(record[key]);
      if (detail) return detail;
    }

    for (const item of Object.values(record)) {
      const detail = getErrorDetail(item);
      if (detail) return detail;
    }
  }

  return null;
}

function getCookie(name: string) {
  const value = document.cookie
    .split('; ')
    .find((row) => row.startsWith(`${name}=`));

  return value ? decodeURIComponent(value.split('=').slice(1).join('=')) : '';
}

function getDownloadFileName(contentDisposition: string | null) {
  const match = contentDisposition?.match(/filename="?([^"]+)"?/i);
  return match?.[1] ?? 'polypbase_export.csv';
}
