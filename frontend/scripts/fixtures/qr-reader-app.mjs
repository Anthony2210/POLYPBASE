// A production build of the app served locally, with synthetic box data for
// the QR reader QA. Development StrictMode would start the camera twice, so
// timings and camera checks use the build users run.
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { adminFixtures, organization } from './admin-desktop.mjs';
import { emptyProfilePhotoResponse } from './profile-photo.mjs';

export { organization };
export const GLOBAL_ID = 'c0ffee00-1234-4567-89ab-0123456789ab';
export const UNKNOWN_GLOBAL_ID = 'c0ffee00-1234-4567-89ab-0123456789ff';
export const apiPath = /^\/(?:api|boites|accounts|bac)(?:\/|$)/;

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const speciesList = [
  { id: 7, scientific_name: 'Aurelia aurita', genus_species_code: 'AAU' },
  { id: 8, scientific_name: 'Chrysaora hysoscella', genus_species_code: 'CHY' },
  { id: 9, scientific_name: 'Cassiopea andromeda', genus_species_code: 'CAN' },
];
const zones = [
  { id: 1, name: 'Étuve 15 °C' },
  { id: 2, name: 'Étuve 10 °C' },
  { id: 3, name: 'Armoire 20 °C' },
];

function syntheticBox(
  id,
  code,
  speciesIndex,
  zoneIndex,
  counts,
  status = 'active',
) {
  const species = { ...speciesList[speciesIndex], common_name: '' };
  return {
    id,
    global_code: code,
    local_code: code,
    previous_global_code: null,
    former_codes: [],
    box_number: String(id),
    status,
    organization,
    species,
    strain: {
      id: 11,
      code: `${species.genus_species_code}-SYN-1`,
      name: 'Souche 1',
      species,
    },
    thermal_zone: {
      ...zones[zoneIndex],
      zone_type: 'incubator',
      is_active: true,
    },
    entered_on: '2026-01-05',
    latest_measurement: counts
      ? {
          id: id * 10,
          measured_on: '2026-12-21',
          polyp_count: counts[0],
          ephyrae_count: counts[1],
        }
      : null,
  };
}

export const boxes = [
  syntheticBox(901, 'SYN-AAU-1.001', 0, 0, [148, 0]),
  syntheticBox(902, 'SYN-CHY-1.004', 1, 1, [35, 2]),
  syntheticBox(903, 'SYN-CAN-2.002', 2, 2, [112, 0]),
  syntheticBox(904, 'SYN-AAU-1.003', 0, 1, [61, 4]),
  syntheticBox(905, 'SYN-AAU-2.001', 0, 2, [0, 12]),
  syntheticBox(906, 'SYN-AAU-0.900', 0, 0, [9, 0], 'inactive'),
];

export function qrReaderFixtures() {
  const base = adminFixtures(1);
  return {
    ...base,
    '/api/dashboard/': {
      ...base['/api/dashboard/'],
      recent_accesses: boxes.slice(0, 4).map((box, index) => ({
        id: index + 1,
        object_id: String(box.id),
        description: box.global_code,
        metadata: { box_id: box.id },
        created_at: `2026-12-2${index}T09:00:00Z`,
        user: 'synthetic-admin',
      })),
    },
    '/api/boxes/': {
      count: boxes.length,
      next: null,
      previous: null,
      results: boxes,
    },
    [`/api/boxes/global/${GLOBAL_ID}/`]: {
      id: boxes[0].id,
      global_id: GLOBAL_ID,
      global_code: boxes[0].global_code,
    },
  };
}

/**
 * Answers every API call locally: fixtures, a 404 for unknown paths, and
 * `onRequest` first when it returns a value (a held or failed answer).
 */
export async function routeQrReaderApi(
  context,
  origin,
  onRequest = () => undefined,
) {
  const data = qrReaderFixtures();
  const unexpected = [];
  let isClosing = false;
  context.once('close', () => {
    isClosing = true;
  });
  await context.route('**/*', async (route) => {
    try {
      return await answer(route);
    } catch (error) {
      // A request still in flight while its test closes the context.
      if (!isClosing && !/already handled|closed/i.test(String(error)))
        throw error;
    }
  });
  async function answer(route) {
    const { origin: target, pathname } = new URL(route.request().url());
    if (target !== origin || !apiPath.test(pathname)) return route.continue();
    const photo = emptyProfilePhotoResponse(route, pathname);
    if (photo) return photo;
    const handled = await onRequest(route, pathname);
    if (handled !== undefined) return handled;
    if (Object.hasOwn(data, pathname))
      return route.fulfill({ json: data[pathname] });
    const detail = pathname.match(/^\/api\/boxes\/(\d+)\/$/);
    const known = detail && boxes.find((box) => box.id === Number(detail[1]));
    if (known) return route.fulfill({ json: known });
    if (/^\/api\/boxes\/global\//.test(pathname))
      return route.fulfill({ status: 404, json: { detail: 'Not found.' } });
    unexpected.push(pathname);
    return route.fulfill({ json: {} });
  }
  await context.addInitScript((id) => {
    localStorage.setItem('polypbase.activeOrganizationId', String(id));
  }, organization.id);
  return unexpected;
}

export async function startBuiltApp() {
  const directory = await mkdtemp(join(tmpdir(), 'polypbase-qr-reader-'));
  const outDir = join(directory, 'dist');
  await build({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true },
  });
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    const file = join(outDir, normalize(pathname).replace(/^([/\\])+/, ''));
    const target =
      existsSync(file) && statSync(file).isFile()
        ? file
        : join(outDir, 'index.html');
    response.writeHead(200, {
      'content-type': MIME[extname(target)] ?? 'application/octet-stream',
    });
    response.end(await readFile(target));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    directory,
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
