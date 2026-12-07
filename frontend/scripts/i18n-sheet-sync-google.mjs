import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  BACKUP_TAB_TITLE,
  TAB_TITLE,
  buildSheetRows,
  parseSheetValues,
} from './i18n-sheet-sync.mjs';
import {
  buildCatalogTabs,
  SECTIONS_TAB_TITLE,
  TRANSLATIONS_TAB_TITLE,
} from './i18n-sheet-catalog.mjs';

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

// Sheets API field masks. Google rejects the whole request with HTTP 400
// (INVALID_ARGUMENT) when a mask's parentheses are unbalanced, so each mask is
// defined once here and checked by hasBalancedParentheses in the tests.
export const CATALOG_FIELDS =
  'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))';
export const READ_FIELDS =
  'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),data(rowData(values(userEnteredValue))))';
export const WRITE_FIELDS = 'userEnteredValue';

/** Every field mask the client sends, for balance checking. */
export const SHEET_FIELDS = [CATALOG_FIELDS, READ_FIELDS, WRITE_FIELDS];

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

// The Sheets API does not decode "+" as a space in query values such as
// `ranges`, but URLSearchParams encodes spaces as "+". Re-encode them as %20;
// every other character (a literal "+", quotes, non-ASCII) is already
// correctly percent-encoded by URLSearchParams.
const encodeQuery = (params) => params.toString().replace(/\+/g, '%20');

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

const tabWidths = new Map([
  [TAB_TITLE, 10],
  [BACKUP_TAB_TITLE, 10],
  [TRANSLATIONS_TAB_TITLE, 8],
  [SECTIONS_TAB_TITLE, 8],
]);

export class MissingTabError extends Error {}

const cellValue = (cell) =>
  cell?.stringValue ??
  cell?.formulaValue ??
  cell?.numberValue ??
  cell?.boolValue ??
  '';

function tabValues(snapshot, title) {
  const width = tabWidths.get(title);
  return (snapshot.tabs.get(title)?.cells ?? []).map((row) => {
    const values = row.slice(0, width).map(cellValue);
    while (values.length && values.at(-1) === '') values.pop();
    return values;
  });
}

function updateRequests(snapshot, grids) {
  const requests = [];
  const ids = new Set(snapshot.ids);
  let nextId = 0;
  for (const [title, rows] of grids) {
    const before = snapshot.tabs.get(title);
    const width = (before?.cells ?? []).reduce(
      (max, row) => Math.max(max, row.length),
      tabWidths.get(title),
    );
    const height = Math.max(rows.length, before?.cells.length ?? 0, 1);
    while (ids.has(nextId)) nextId += 1;
    const sheetId = before?.properties.sheetId ?? nextId++;
    if (!before) {
      requests.push({
        addSheet: {
          properties: {
            title,
            sheetId,
            gridProperties: {
              rowCount: Math.max(1000, height),
              columnCount: 26,
            },
          },
        },
      });
    } else {
      const grid = before.properties.gridProperties;
      for (const [dimension, required, size] of [
        ['ROWS', height, grid.rowCount],
        ['COLUMNS', width, grid.columnCount],
      ]) {
        if (required > size)
          requests.push({
            appendDimension: {
              sheetId,
              dimension,
              length: required - size,
            },
          });
      }
    }
    requests.push({
      updateCells: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: height,
          startColumnIndex: 0,
          endColumnIndex: width,
        },
        fields: WRITE_FIELDS,
        rows: Array.from({ length: height }, (_, i) => ({
          values: Array.from({ length: width }, (_, j) => {
            const value = rows[i]?.[j];
            if (value == null || value === '') return {};
            // Typed UpdateCells is the atomic equivalent of RAW text and
            // USER_ENTERED formulas, without parsing any untrusted string.
            const field =
              title === SECTIONS_TAB_TITLE && i > 0 && (j === 2 || j === 3)
                ? 'formulaValue'
                : ({ boolean: 'boolValue', number: 'numberValue' }[
                    typeof value
                  ] ?? 'stringValue');
            return { userEnteredValue: { [field]: value } };
          }),
        })),
      },
    });
  }
  return requests;
}

/** Read only owned cells; use a read-only OAuth scope for import. */
export async function createSheetsClient(config, fetchImpl = fetch) {
  const token = await getAccessToken(config, fetchImpl);
  const headers = { authorization: `Bearer ${token}` };
  const base = `${SHEETS_BASE}/${encodeURIComponent(config.spreadsheetId)}`;
  const call = (path, options, what) =>
    request(fetchImpl, `${base}${path}`, { headers, ...options }, what);

  async function snapshot(titles) {
    const catalog = await call(
      `?fields=${CATALOG_FIELDS}`,
      {},
      'list sheet titles',
    );
    const properties = (catalog.sheets ?? []).map((sheet) => sheet.properties);
    const owned = properties.filter(({ title }) => titles.includes(title));
    const tabs = new Map();
    if (owned.length) {
      const params = new URLSearchParams({ fields: READ_FIELDS });
      for (const { title } of owned) params.append('ranges', `'${title}'`);
      const data = await call(`?${encodeQuery(params)}`, {}, 'read bot tabs');
      for (const sheet of data.sheets ?? []) {
        const { properties: tab } = sheet;
        if (!titles.includes(tab.title)) continue;
        const cells = (sheet.data?.[0]?.rowData ?? []).map((row) => {
          const values = (row.values ?? []).map(
            (cell) => cell.userEnteredValue ?? null,
          );
          while (values.length && values.at(-1) === null) values.pop();
          return values;
        });
        while (cells.length && !cells.at(-1).length) cells.pop();
        tabs.set(tab.title, { properties: tab, cells });
      }
      if (
        owned.some(
          ({ title, sheetId }) =>
            tabs.get(title)?.properties.sheetId !== sheetId,
        )
      )
        throw new Error('Bot tabs changed while being read; retry the sync');
    }
    return { tabs, ids: properties.map(({ sheetId }) => sheetId) };
  }

  return {
    snapshot,
    async readTab() {
      const before = await snapshot([TAB_TITLE]);
      if (!before.tabs.has(TAB_TITLE))
        throw new MissingTabError(
          `tab ${JSON.stringify(TAB_TITLE)} is missing`,
        );
      return { values: tabValues(before, TAB_TITLE) };
    },
    async writeTabs(before, grids) {
      if (config.readOnly)
        throw new Error('Cannot write with a read-only client');
      await call(
        ':batchUpdate',
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ requests: updateRequests(before, grids) }),
        },
        'write bot tabs',
      );
    },
  };
}

/** Recheck every owned grid, then create/resize/write them in one atomic batch. */
export async function syncBotTabs(client, queue, inventory, metadata) {
  const titles = [...tabWidths.keys()];
  const first = await client.snapshot(titles);
  const previous = tabValues(first, TAB_TITLE);
  const { rows } = buildSheetRows(queue, parseSheetValues(previous).rows);
  const { translations, sections } = buildCatalogTabs(
    inventory,
    metadata,
    tabValues(first, SECTIONS_TAB_TITLE),
  );
  const latest = await client.snapshot(titles);
  for (const title of titles) {
    if (
      JSON.stringify(first.tabs.get(title)) !==
      JSON.stringify(latest.tabs.get(title))
    )
      return {
        aborted: true,
        reason: `tab ${JSON.stringify(title)} changed since the first read; aborting without writing`,
      };
  }
  await client.writeTabs(
    latest,
    new Map([
      [BACKUP_TAB_TITLE, previous],
      [TAB_TITLE, rows],
      [TRANSLATIONS_TAB_TITLE, translations],
      [SECTIONS_TAB_TITLE, sections],
    ]),
  );
  return { aborted: false, rows, translations, sections };
}
