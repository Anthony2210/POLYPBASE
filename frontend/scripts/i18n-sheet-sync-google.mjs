import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { TAB_TITLE } from './i18n-sheet-sync.mjs';

// Google Sheets API v4 over plain REST with the Node.js built-in fetch, so
// this tool adds no npm dependency. Authentication supports Workload Identity
// Federation (GitHub Actions OIDC token, no key) and, locally, a service
// account key file. The client only ever addresses the bot-owned tab.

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

async function request(fetchImpl, url, options, what) {
  const response = await fetchImpl(url, options);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `${what} failed: HTTP ${response.status} ${body.slice(0, 500)}`,
    );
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

async function wifAccessToken(auth, fetchImpl) {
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
        scope: [SHEETS_SCOPE],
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

async function keyAccessToken(auth, fetchImpl) {
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
    {
      iss: auth.clientEmail,
      scope: SHEETS_SCOPE,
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
  return config.auth.mode === 'wif'
    ? wifAccessToken(config.auth, fetchImpl)
    : keyAccessToken(config.auth, fetchImpl);
}

const tabRange = (range) => `'${TAB_TITLE}'!${range}`;
const encodedRange = (range) => encodeURIComponent(tabRange(range));

/**
 * Sheets client scoped to the bot-owned tab. Reads and writes only that tab;
 * creating it when missing; no other tab is ever addressed.
 */
export async function createSheetsClient(config, fetchImpl = fetch) {
  const token = await getAccessToken(config, fetchImpl);
  const headers = { authorization: `Bearer ${token}` };
  const base = `${SHEETS_BASE}/${encodeURIComponent(config.spreadsheetId)}`;
  const call = async (url, options, what) => {
    try {
      return await request(fetchImpl, url, { headers, ...options }, what);
    } catch (error) {
      if (error.message.includes('HTTP 404') && options?.allowMissing)
        return null;
      throw error;
    }
  };

  return {
    /** Current cells of the bot tab, creating the tab when it is missing. */
    async getTabValues() {
      const data = await call(
        `${base}/values/${encodedRange('A1:J')}`,
        { allowMissing: true },
        'read bot tab',
      );
      if (data) return data;
      await call(
        `${base}:batchUpdate`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            requests: [{ addSheet: { properties: { title: TAB_TITLE } } }],
          }),
        },
        'create bot tab',
      );
      return { values: [] };
    },

    /** Replace the whole bot tab with the given rows (header included). */
    async replaceTabValues(rows) {
      const last = rows.length;
      await call(
        `${base}/values/${encodedRange(`A1:J${Math.max(last, 1)}`)}:clear`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: '{}',
        },
        'clear bot tab',
      );
      const range = tabRange(`A1:J${Math.max(last, 1)}`);
      await call(
        `${base}/values/${encodedRange(`A1:J${Math.max(last, 1)}`)}?valueInputOption=RAW`,
        {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            range,
            majorDimension: 'ROWS',
            values: rows,
          }),
        },
        'write bot tab',
      );
    },
  };
}
