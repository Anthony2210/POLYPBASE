import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import './test-chart-readability.mjs';
import './test-biological-timeline.mjs';

const source = readFileSync(
  new URL('../src/utils/chartBiology.ts', import.meta.url),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const exports = {};
vm.runInNewContext(outputText, { exports, Date });

const reading = (id, date, polyps, ephyrae) => ({
  id,
  date,
  polypCount: polyps,
  ephyraeCount: ephyrae,
});

test('zero/zero is a real plotted reading, unlike a missing period', () => {
  const first = reading(1, '2026-02-01', 0, 0);
  const second = reading(2, '2026-02-19', 2, 1);
  const segments = exports.splitMeasurementsOnGaps([first, second]);
  assert.equal(segments.length, 2);
  assert.equal(segments[0][0].polypCount, 0);
  assert.equal(segments[0][0].ephyraeCount, 0);
  assert.equal(exports.splitMeasurementsOnGaps([]).length, 0);
  assert.equal(
    exports.splitMeasurementsOnGaps([first, reading(3, '2026-02-11', 0, 4)])
      .length,
    1,
  );
});

test('gap threshold counts calendar days even across daylight saving', () => {
  const values = [
    reading(1, '2026-03-22', 0, 1),
    reading(2, '2026-04-02', 0, 1),
  ];
  assert.equal(exports.splitMeasurementsOnGaps(values).length, 2);
});

test('legend keeps one series on, without changing readings', () => {
  const initial = { polyps: true, ephyrae: true };
  const onlyEphyrae = exports.toggleChartSeries(initial, 'polyps');
  assert.equal(initial.polyps, true);
  assert.equal(onlyEphyrae.polyps, false);
  assert.equal(exports.toggleChartSeries(onlyEphyrae, 'ephyrae'), onlyEphyrae);
  assert.equal(exports.toggleChartSeries(onlyEphyrae, 'polyps').polyps, true);
});

test('pinned detail takes precedence over focus and hover until explicitly replaced or cleared', () => {
  const first = reading(1, '2026-02-01', 0, 0);
  const second = reading(2, '2026-02-03', 2, 3);
  assert.equal(exports.resolveChartDetail(first, second, second), first);
  assert.equal(exports.resolveChartDetail(second, first, first), second);
  assert.equal(exports.resolveChartDetail(null, first, second), first);
  assert.equal(exports.resolveChartDetail(null, null, second), second);
  assert.equal(exports.resolveChartDetail(null, null, null), null);
});

test('Escape clears only the pinned measurement, event or location detail', () => {
  for (const pinned of [
    { id: 'measurement-1' },
    { id: 'event-transfer-1' },
    { id: 'location-zone-1' },
  ]) {
    const result = exports.dismissPinnedChartDetail('Escape', pinned);
    assert.equal(result.handled, true);
    assert.equal(result.pinned, null);
  }
  const pinned = { id: 'event-transfer-1' };
  const enter = exports.dismissPinnedChartDetail('Enter', pinned);
  assert.equal(enter.handled, false);
  assert.equal(enter.pinned, pinned);
  const space = exports.dismissPinnedChartDetail(' ', pinned);
  assert.equal(space.handled, false);
  assert.equal(space.pinned, pinned);
  const empty = exports.dismissPinnedChartDetail('Escape', null);
  assert.equal(empty.handled, true);
  assert.equal(empty.pinned, null);
});

test('selection only resolves to an observed point in the visible window', () => {
  const visible = [reading(1, '2026-02-01', 0, 0)];
  assert.equal(exports.selectedVisibleReading(visible, 1)?.polypCount, 0);
  assert.equal(exports.selectedVisibleReading(visible, 2), null);
  assert.equal(
    exports.resolveChartDetail(
      exports.selectedVisibleReading([], 1),
      null,
      null,
    ),
    null,
  );
});

test('detail values retain zeros and omit absent optional salinity', () => {
  const labels = { polyps: 'Polypes', ephyrae: 'Éphyrules', salinity: 'PSU' };
  const values = exports.chartBiologicalValues(
    { polypCount: 0, ephyraeCount: 0, salinity: 0 },
    labels,
  );
  assert.deepEqual(
    Array.from(values, ({ value }) => value),
    ['0', '0', '0'],
  );
  assert.equal(
    exports.chartBiologicalValues(
      { polypCount: 0, ephyraeCount: 0, salinity: null },
      labels,
    ).length,
    2,
  );
});

test('detail placement prefers above, flips below and clamps to chart bounds', () => {
  const bounds = { width: 240, height: 200 };
  const panel = { width: 100, height: 68 };
  const upper = exports.placeChartDetail({ x: 8, y: 16 }, bounds, panel);
  assert.equal(upper.placement, 'below');
  assert.equal(upper.left, 8);
  assert.equal(upper.top, 24);
  const lower = exports.placeChartDetail({ x: 235, y: 185 }, bounds, panel);
  assert.equal(lower.placement, 'above');
  assert.equal(lower.left, 132);
  assert.equal(lower.top, 109);
  const anchor = { x: 120, y: 100 };
  const tall = exports.placeChartDetail(anchor, bounds, {
    width: 224,
    height: 170,
  });
  assert.equal(tall.placement, 'overlay');
  assert.equal(tall.left, 8);
  assert.ok(tall.top >= 8 && tall.top + 170 <= bounds.height - 8);
  const oversized = exports.placeChartDetail(anchor, bounds, {
    width: 224,
    height: 210,
  });
  assert.equal(oversized.placement, 'overlay');
  assert.equal(oversized.left, 8);
  assert.equal(oversized.top, 8);
});

test('probe placement uses measured width rather than flipping at the midpoint', () => {
  for (const width of [280, 760, 1200]) {
    const bounds = { width, height: 320 };
    const panel = { width: 150, height: 98 };
    const left = exports.placeChartDetail({ x: 44, y: 22 }, bounds, panel, {
      axis: 'horizontal',
    });
    assert.equal(left.placement, 'right');
    assert.equal(left.left, 56);
    const right = exports.placeChartDetail(
      { x: width - 16, y: 22 },
      bounds,
      panel,
      { axis: 'horizontal' },
    );
    assert.equal(right.placement, 'left');
    assert.equal(right.left + panel.width, width - 28);
  }
  const bounds = { width: 800, height: 320 };
  const panel = { width: 124, height: 78 };
  const position = exports.placeChartDetail({ x: 410, y: 22 }, bounds, panel, {
    axis: 'horizontal',
  });
  assert.equal(position.placement, 'right');
});

test('tooltip measurement follows wrapping, resize and the scrolled plot anchor', () => {
  let notify;
  let scrollLeft = 0;
  let height = 95;
  let width = 0;
  let maxHeight = 0;
  let pageTop = 36;
  const listeners = new Map();
  const viewportListeners = new Map();
  const addListener = (map) => (type, callback) => map.set(type, callback);
  const removeListener = (map) => (type, callback) => {
    assert.equal(map.get(type), callback);
    map.delete(type);
  };
  const visualViewport = {
    width: 1000,
    height: 800,
    offsetLeft: 0,
    offsetTop: 0,
    addEventListener: addListener(viewportListeners),
    removeEventListener: removeListener(viewportListeners),
  };
  const observed = new Set();
  const tooltip = {};
  vm.runInNewContext(outputText, {
    exports: tooltip,
    ResizeObserver: class {
      constructor(onResize) {
        notify = onResize;
      }
      observe(element) {
        observed.add(element);
      }
      disconnect() {
        observed.clear();
      }
    },
  });
  const canvas = {
    clientWidth: 320,
    clientHeight: 180,
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
    ownerDocument: {
      defaultView: {
        visualViewport,
        addEventListener: addListener(listeners),
        removeEventListener: removeListener(listeners),
      },
    },
    getBoundingClientRect: () => ({ left: 18, top: pageTop }),
  };
  const svg = {
    getBoundingClientRect: () => ({ height: 180 }),
    getScreenCTM: () => ({ left: 18 - scrollLeft, top: pageTop }),
    createSVGPoint: () => ({
      matrixTransform(matrix) {
        return { x: this.x + matrix.left, y: this.y + matrix.top };
      },
    }),
  };
  const panel = {
    offsetParent: canvas,
    style: {
      setProperty(name, value) {
        if (name === '--chart-tooltip-available-width')
          width = Number.parseFloat(value);
        else if (name === '--chart-tooltip-available-height')
          maxHeight = Number.parseFloat(value);
        else assert.fail(`Unexpected tooltip property ${name}`);
      },
    },
    getBoundingClientRect: () => ({
      width,
      height: Math.min(height, maxHeight || height),
    }),
  };

  const stop = tooltip.watchChartTooltip(canvas, svg, panel, { x: 24, y: 24 });
  assert.deepEqual(observed, new Set([canvas, svg, panel]));
  assert.equal(width, 304);
  assert.equal(panel.style.top, '32px');
  assert.equal(panel.style.visibility, 'visible');

  canvas.clientWidth = 240;
  height = 225; // The same text takes more lines at the narrowed width.
  notify();
  assert.equal(width, 224);
  assert.equal(maxHeight, 164);
  assert.equal(panel.style.top, '8px');
  assert.equal(panel.style.visibility, 'visible');

  const scroll = listeners.get('scroll');
  scrollLeft = 28;
  scroll({ target: canvas });
  assert.equal(panel.style.visibility, 'hidden');
  scrollLeft = 0;
  height = 120;
  scroll({ target: canvas });
  assert.equal(panel.style.visibility, 'visible');

  pageTop = -60;
  listeners.get('scroll')({ target: canvas });
  assert.equal(maxHeight, 104);
  assert.equal(panel.style.top, '68px');
  visualViewport.offsetTop = 20;
  visualViewport.offsetLeft = 30;
  visualViewport.width = 160;
  visualViewport.height = 90;
  viewportListeners.get('resize')();
  assert.equal(width, 144);
  assert.equal(maxHeight, 74);
  assert.equal(panel.style.left, '20px');
  assert.equal(panel.style.top, '88px');
  pageTop = -190;
  listeners.get('resize')();
  assert.equal(panel.style.visibility, 'hidden');

  stop();
  assert.equal(listeners.size, 0);
  assert.equal(viewportListeners.size, 0);
  assert.equal(observed.size, 0);
});
