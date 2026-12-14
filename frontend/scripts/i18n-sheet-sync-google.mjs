import { createSign, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { buildReviewerWorkbook } from './i18n-sheet-reviewer-tabs.mjs';
import {
  createTabReader,
  PROTECTION_FIELDS,
  syncCatalogTabs,
  updateRequests,
  WRITTEN_TITLES,
} from './i18n-sheet-transport.mjs';

export {
  CATALOG_FIELDS,
  MissingTabError,
  PROTECTION_FIELDS,
  READ_FIELDS,
  SHEET_FIELDS,
  WRITE_FIELDS,
} from './i18n-sheet-transport.mjs';

// Google Sheets API v4 over plain REST with the Node.js built-in fetch, so
// this tool adds no npm dependency. Authentication supports Workload Identity
// Federation (GitHub Actions OIDC token, no key) and, locally, a service
// account key file.

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const STS_TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS =
  'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const OIDC_SUBJECT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

const base64url = (buffer) => buffer.toString('base64url');

/** A Sheets field mask is only valid when its parentheses are balanced. */
export function hasBalancedParentheses(fields) {
  let depth = 0;
  for (const char of fields) {
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

async function request(fetchImpl, url, options, what) {
  const response = await fetchImpl(url, options);
  if (!response.ok) {
    // Google error bodies can include private cell contents or identifiers,
    // so surface only the status enum, never the body or its message.
    let status;
    try {
      status = (await response.json())?.error?.status;
    } catch {
      status = undefined;
    }
    const detail = typeof status === 'string' ? ` (${status})` : '';
    throw new Error(`${what} failed: HTTP ${response.status}${detail}`);
  }
  return response.json();
}

/** Resolve the spreadsheet id and the authentication mode from the env. */
export function resolveConfig(env) {
  const spreadsheetId = env.I18N_SHEET_SPREADSHEET_ID?.trim();
  if (!spreadsheetId)
    throw new Error(
      'I18N_SHEET_SPREADSHEET_ID is not set (repository variable in CI)',
    );
  if (
    env.ACTIONS_ID_TOKEN_REQUEST_URL &&
    env.ACTIONS_ID_TOKEN_REQUEST_TOKEN &&
    env.I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER &&
    env.I18N_SHEET_SYNC_SERVICE_ACCOUNT
  ) {
    return {
      spreadsheetId,
      serializedActions: env.GITHUB_ACTIONS === 'true',
      auth: {
        mode: 'wif',
        provider: env.I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER.trim(),
        serviceAccount: env.I18N_SHEET_SYNC_SERVICE_ACCOUNT.trim(),
        oidcUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
        oidcToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      },
    };
  }
  if (env.GOOGLE_APPLICATION_CREDENTIALS) {
    const credentials = JSON.parse(
      readFileSync(env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'),
    );
    if (!credentials.client_email || !credentials.private_key)
      throw new Error(
        'GOOGLE_APPLICATION_CREDENTIALS must be a service account key file',
      );
    return {
      spreadsheetId,
      auth: {
        mode: 'key',
        clientEmail: credentials.client_email,
        privateKey: credentials.private_key,
        tokenUrl: credentials.token_uri || DEFAULT_TOKEN_URL,
      },
    };
  }
  throw new Error(
    'No Google credentials: set I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER and ' +
      'I18N_SHEET_SYNC_SERVICE_ACCOUNT with the Actions OIDC token (CI), or ' +
      'GOOGLE_APPLICATION_CREDENTIALS pointing to a service account key (local).',
  );
}

async function getOidcToken(auth, fetchImpl) {
  const url = `${auth.oidcUrl}&audience=${encodeURIComponent(auth.provider)}`;
  const data = await request(
    fetchImpl,
    url,
    { headers: { authorization: `bearer ${auth.oidcToken}` } },
    'GitHub OIDC token request',
  );
  if (!data.value)
    throw new Error('GitHub OIDC token request returned no token');
  return data.value;
}

async function wifAccessToken(auth, fetchImpl, scope) {
  const oidcToken = await getOidcToken(auth, fetchImpl);
  const form = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    audience: auth.provider,
    scope: CLOUD_PLATFORM_SCOPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    subject_token: oidcToken,
    subject_token_type: OIDC_SUBJECT_TOKEN_TYPE,
  });
  const sts = await request(
    fetchImpl,
    STS_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    },
    'STS token exchange',
  );
  const data = await request(
    fetchImpl,
    `${IAM_CREDENTIALS}/${encodeURIComponent(auth.serviceAccount)}:generateAccessToken`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${sts.access_token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        scope: [scope],
        lifetime: '3600s',
      }),
    },
    'IAM generateAccessToken',
  );
  if (!data.accessToken)
    throw new Error('IAM generateAccessToken returned no accessToken');
  return data.accessToken;
}

function signJwt(claims, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const input = `${base64url(Buffer.from(JSON.stringify(header)))}.${base64url(
    Buffer.from(JSON.stringify(claims)),
  )}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKey, 'base64url')}`;
}

async function keyAccessToken(auth, fetchImpl, scope) {
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
    {
      iss: auth.clientEmail,
      scope,
      aud: auth.tokenUrl,
      iat: now,
      exp: now + 3600,
    },
    auth.privateKey,
  );
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const data = await request(
    fetchImpl,
    auth.tokenUrl,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    },
    'service account token request',
  );
  if (!data.access_token)
    throw new Error('service account token request returned no access_token');
  return data.access_token;
}

export async function getAccessToken(config, fetchImpl = fetch) {
  const scope = config.readOnly ? `${SHEETS_SCOPE}.readonly` : SHEETS_SCOPE;
  return config.auth.mode === 'wif'
    ? wifAccessToken(config.auth, fetchImpl, scope)
    : keyAccessToken(config.auth, fetchImpl, scope);
}

const LOCK_PREFIX = 'polypbase:i18n-sheet-sync:v1:';
const LOCK_MARKER =
  /^polypbase:i18n-sheet-sync:v1:(\d{13}):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(:actions)?$/;
// Longer than the Actions job timeout; do not remove an in-flight run's lock.
const STALE_LOCK_AGE_MS = 30 * 60 * 1000;
const deleteProtection = (protectedRangeId) => ({
  deleteProtectedRange: { protectedRangeId },
});

function botEmail(config) {
  return (
    config.auth.mode === 'wif'
      ? config.auth.serviceAccount
      : config.auth.clientEmail
  )?.trim();
}

function createTabProtection(call, batchUpdate, config) {
  async function listProtections() {
    const { sheets = [] } = await call(
      `?fields=${PROTECTION_FIELDS}`,
      {},
      'read sync protections',
    );
    return sheets;
  }

  function syncLocks(sheets) {
    return sheets
      .filter(({ properties: { title } }) => WRITTEN_TITLES.includes(title))
      .flatMap(({ protectedRanges = [] }) => protectedRanges)
      .flatMap(({ protectedRangeId, description, range }) => {
        const match = LOCK_MARKER.exec(description);
        if (
          !match ||
          !Number.isInteger(protectedRangeId) ||
          !range ||
          Object.keys(range).some((key) => key !== 'sheetId')
        )
          return [];
        return [
          {
            protectedRangeId,
            createdAt: Number(match[1]),
            fromActions: Boolean(match[2]),
          },
        ];
      });
  }

  async function release(description, acquiredIds) {
    const failures = [];
    let ids;
    try {
      // duplicateSheet can copy protections under fresh IDs. Find this run's
      // marker again even when the rebuild response was lost.
      const sheets = await listProtections();
      ids = sheets.flatMap(({ protectedRanges = [] }) =>
        protectedRanges
          .filter((entry) => entry.description === description)
          .map(({ protectedRangeId }) => protectedRangeId)
          .filter(Number.isInteger),
      );
    } catch (error) {
      failures.push(error);
      ids = acquiredIds;
    }
    for (const protectionId of [...new Set(ids)].sort((a, b) => a - b)) {
      try {
        await batchUpdate(
          [deleteProtection(protectionId)],
          'release sync protection',
        );
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new Error(
        `Could not confirm sync protection cleanup: ${failures.map((error) => error.message).join('; ')}`,
      );
  }

  return async function withTabProtection(targets, work) {
    if (config.readOnly)
      throw new Error('Cannot protect with a read-only client');
    const bot = botEmail(config);
    if (!bot) throw new Error('No bot account for sync protection');

    const sheets = await listProtections();
    if (
      targets.some(
        ({ title, sheetId }) =>
          !sheets.some(
            ({ properties }) =>
              properties.title === title && properties.sheetId === sheetId,
          ),
      )
    )
      throw new Error(
        'A bot tab changed before acquiring sync protection; retry the sync',
      );
    const now = Date.now();
    const locks = syncLocks(sheets);
    // The main Actions workflow serializes runs, so a preceding Actions lock
    // is a crash leftover even if the replacement run starts immediately.
    const serialized = config.serializedActions;
    if (
      locks.some(
        ({ createdAt, fromActions }) =>
          !(serialized && fromActions) && now - createdAt < STALE_LOCK_AGE_MS,
      )
    )
      throw new Error(
        'Another sync protection is still active; retry the sync later',
      );
    if (locks.length)
      await batchUpdate(
        locks.map(({ protectedRangeId }) => deleteProtection(protectedRangeId)),
        'remove stale sync protections',
      );

    const description = `${LOCK_PREFIX}${now}:${randomUUID()}${serialized ? ':actions' : ''}`;
    let ids = [];
    let result;
    let failure;
    let cleanupFailure;
    try {
      // Unbounded GridRange protects the whole tab, including new rows/columns.
      // Google Sheets owners can still edit, regardless of the editor list.
      const { replies } = await batchUpdate(
        targets.map(({ sheetId }) => ({
          addProtectedRange: {
            protectedRange: {
              range: { sheetId },
              description,
              warningOnly: false,
              editors: { users: [bot], domainUsersCanEdit: false },
            },
          },
        })),
        'acquire sync protection',
      );
      ids = (replies ?? [])
        .map(
          ({ addProtectedRange }) =>
            addProtectedRange?.protectedRange?.protectedRangeId,
        )
        .filter(Number.isInteger);
      if (ids.length !== targets.length)
        throw new Error('Sync protection acquisition returned no ID');
      result = await work();
    } catch (error) {
      failure = error;
    } finally {
      try {
        // If acquisition failed ambiguously, the unique marker is still known.
        await release(description, ids);
      } catch (cleanupError) {
        cleanupFailure = cleanupError;
      }
    }
    if (failure && cleanupFailure)
      throw new AggregateError(
        [failure, cleanupFailure],
        `${failure.message}; ${cleanupFailure.message}`,
      );
    if (failure || cleanupFailure) throw failure ?? cleanupFailure;
    return result;
  };
}

/** Read only owned cells; use a read-only OAuth scope for import. */
export async function createSheetsClient(config, fetchImpl = fetch) {
  const token = await getAccessToken(config, fetchImpl);
  const headers = { authorization: `Bearer ${token}` };
  const base = `${SHEETS_BASE}/${encodeURIComponent(config.spreadsheetId)}`;
  const call = (path, options, what) =>
    request(fetchImpl, `${base}${path}`, { headers, ...options }, what);

  const batchUpdate = (requests, what) =>
    call(
      ':batchUpdate',
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ requests }),
      },
      what,
    );

  return {
    ...createTabReader(call),
    withTabProtection: createTabProtection(call, batchUpdate, config),
    async writeTabs(before, layout) {
      if (config.readOnly)
        throw new Error('Cannot write with a read-only client');
      await batchUpdate(
        updateRequests(before, layout, botEmail(config)),
        'write bot tabs',
      );
    },
  };
}

/** Recheck the workbook inputs, then replace the bot tabs in one atomic batch. */
export function syncBotTabs(
  client,
  inventory,
  metadata,
  references,
  retirements = {},
) {
  return syncCatalogTabs(client, (state) =>
    buildReviewerWorkbook(
      inventory,
      metadata,
      { ...state, retirements },
      references,
    ),
  );
}
