import assert from 'node:assert/strict';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const required = new Set([
  'Administration header and section controls at 1440 px',
  'Administration header and section controls at 1024 px',
  ...[900, 420].flatMap((height) =>
    ['Suivi', 'Profil'].map(
      (current) =>
        `Desktop navigation stays still at 1440x${height} on ${current}`,
    ),
  ),
  'Navigation shows the current Profile on tablet',
  'Navigation shows the current Profile on phone',
  'Profile photo menu focuses its first action with reduced motion',
  'box dialogs share a compact identity and usable controls at 1440 and 390 px',
  'Labels includes all 201 active boxes across three pages, regardless of measurement',
  'phone navigation moves a visible non-color current indicator',
  'phone chart fits its viewport and distinguishes legend shapes without color',
  'Exports uses the compact chart legend and toggles movements on desktop',
  'Box chart toggles reconstructed-only movements across periods at 1440px',
  'Box chart toggles reconstructed-only movements across periods at 820px',
  'Overview movement toggle works at 1440px (desktop)',
  'Overview movement toggle works at 820px (tablet)',
  'Labels expands and collapses every species group at once',
  'QR label prints long Latin text in the 41 × 28 mm stock',
  'batch print hands off two complete, escaped labels and produces two PDF pages',
  'Overview desktop shows recorded moves and filters them with the range control',
  'Overview touch tablet reveals a recorded move without an origin',
  'Overview movement controls follow the selected organization',
  ...[1440, 1024, 820, 390].map(
    (width) => `Overview planning and compact chart work at ${width}px`,
  ),
  'Overview partial history restores older moves from box detail',
  'Overview keeps its data across the organization switch',
  'Overview keeps its data on a resolved first load',
  'Overview draws the reconstructed historical move like the box page',
  'a checkbox is a small mark, not a full-width 44 px field, on desktop',
  'the label hit area reaches 44 px on coarse pointers without enlarging the box',
  'Overview heading matches the shared page-heading size across phone, tablet and desktop',
  'SegmentedControl uses one unified style, stays still on selection change, and matches FilterBar height',
  'SegmentedControl reaches 44 px touch targets on phone and tablet',
  'Navigation uses label-sticker for Labels and keeps qr-scan for scanning across desktop, tablet and phone',
  'Chromium reading comments fill the second line when clamped',
  'History grid and lazy box preview work in a production build',
  ...[1440, 1024, 390].map(
    (width) =>
      `Personal journal grid and box link work at ${width}px in a production build`,
  ),
  ...['fr', 'en', 'ja'].map(
    (language) =>
      `Removed movement dates and optional reasons render in ${language} in a production build`,
  ),
]);
let summary;

async function* observe(events) {
  for await (const event of events) {
    if (event.type === 'test:summary' && event.data.file === undefined) {
      summary = event.data;
    }
    if (event.type === 'test:pass' && !event.data.skip && !event.data.todo) {
      required.delete(event.data.name);
    }
    yield event;
  }
}

const files = [
  fileURLToPath(new URL('./qa-admin-desktop-browser.mjs', import.meta.url)),
  fileURLToPath(new URL('./qa-box-dialogs-browser.mjs', import.meta.url)),
  fileURLToPath(new URL('./qa-checkbox-browser.mjs', import.meta.url)),
  fileURLToPath(new URL('./qa-labels-browser.mjs', import.meta.url)),
  fileURLToPath(new URL('./qa-journal-browser.mjs', import.meta.url)),
  fileURLToPath(
    new URL('./qa-overview-movements-browser.mjs', import.meta.url),
  ),
  fileURLToPath(new URL('./qa-ui-consistency-browser.mjs', import.meta.url)),
  fileURLToPath(new URL('./qa-reading-comment-browser.mjs', import.meta.url)),
];
for await (const line of run({ files }).compose(observe).compose(spec())) {
  process.stdout.write(line);
}

assert.ok(summary?.success, 'Chromium regression suite did not pass');
assert.equal(
  summary.counts.skipped + summary.counts.todo,
  0,
  'No browser tests may be skipped',
);
assert.deepEqual(
  [...required],
  [],
  'Required browser regressions must execute and pass',
);
