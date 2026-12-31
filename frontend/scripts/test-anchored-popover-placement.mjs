import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load(path, modules = {}, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    ...globals,
    require(id) {
      assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
      return modules[id];
    },
  });
  return exports;
}
const placementModule = load('../src/utils/anchoredPopoverPlacement.ts');
const place = placementModule.getAnchoredPopoverPlacement;
const viewport = { width: 1280, height: 800 };
const anchorAt = (top, left = 200, height = 24) => ({
  top,
  bottom: top + height,
  left,
  right: left + 100,
});

function assertSeparate(anchor, panel, position, viewport) {
  const bounds = {
    left: position.left,
    right: position.left + panel.width,
    top: position.top,
    bottom: position.top + Math.min(panel.height, position.maxHeight),
  };
  assert.ok(
    bounds.bottom <= anchor.top - 6 || bounds.top >= anchor.bottom + 6,
    `Panel ${JSON.stringify(bounds)} overlaps anchor ${JSON.stringify(anchor)}`,
  );
  assert.ok(position.maxHeight >= 0);
  assert.ok(bounds.top >= 12);
  assert.ok(bounds.bottom <= viewport.height - 12);
  assert.ok(bounds.left >= 12);
  assert.ok(bounds.right <= viewport.width - 12);
  return bounds;
}

for (const [name, top, height, side, expectedMax] of [
  ['small menu prefers below when both sides fit', 350, 120, 'below', 408],
  ['panel fits above but not below', 600, 300, 'above', 582],
  ['oversized chart uses the larger lower side', 250, 1200, 'below', 508],
  ['oversized chart uses the larger upper side', 500, 1200, 'above', 482],
  ['equal available space prefers below', 388, 1200, 'below', 370],
  ['anchor at the top edge', 0, 1200, 'below', 758],
  ['anchor at the bottom edge', 776, 1200, 'above', 758],
  ['partially visible top anchor', -12, 1200, 'below', 770],
  ['partially visible bottom anchor', 788, 1200, 'above', 770],
]) {
  test(name, () => {
    const anchor = anchorAt(top);
    const panel = { width: 720, height };
    const position = place(anchor, panel, viewport);
    const bounds = assertSeparate(anchor, panel, position, viewport);
    assert.equal(position.maxHeight, expectedMax);
    if (side === 'above') assert.equal(bounds.bottom, anchor.top - 6);
    else assert.equal(bounds.top, anchor.bottom + 6);
  });
}

test('horizontal start/end menu alignment and viewport edge clamping are preserved', () => {
  const panel = { width: 192, height: 120 };
  assert.equal(place(anchorAt(350, 600), panel, viewport, 'start').left, 600);
  assert.equal(place(anchorAt(350, 600), panel, viewport, 'end').left, 508);
  for (const align of ['start', 'end']) {
    assert.equal(place(anchorAt(350, 0), panel, viewport, align).left, 12);
    assert.equal(place(anchorAt(350, 1250), panel, viewport, align).left, 1076);
  }
});

test('bounding rectangles never overlap across viewport sizes, edges and chart growth', () => {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1440, height: 1000 },
    { width: 960, height: 600 },
    { width: 320, height: 200 },
  ]) {
    for (const top of [
      0,
      12,
      viewport.height / 3,
      viewport.height / 2,
      viewport.height - 24,
    ]) {
      for (const height of [40, 220, 600, 1600]) {
        for (const align of ['start', 'end']) {
          const anchor = anchorAt(top, viewport.width - 100);
          const panel = { width: Math.min(720, viewport.width - 24), height };
          assertSeparate(
            anchor,
            panel,
            place(anchor, panel, viewport, align),
            viewport,
          );
        }
      }
    }
  }
});

// Execute the real hook with controlled DOM measurements and explicit observer delivery.
function hookHarness({
  top = 500,
  height = 220,
  align = 'start',
  cover = null,
} = {}) {
  // Node's EventTarget needs object options to remove captured listeners reliably.
  class BrowserEvents extends EventTarget {
    addEventListener(type, listener, options) {
      super.addEventListener(
        type,
        listener,
        typeof options === 'boolean' ? { capture: options } : options,
      );
    }
    removeEventListener(type, listener, options) {
      super.removeEventListener(
        type,
        listener,
        typeof options === 'boolean' ? { capture: options } : options,
      );
    }
  }
  const document = new BrowserEvents();
  const window = Object.assign(new BrowserEvents(), {
    innerWidth: 1280,
    innerHeight: 800,
  });
  class Node {}
  class CustomEvent extends Event {
    constructor(type, { detail }) {
      super(type);
      this.detail = detail;
    }
  }
  let anchorRect = anchorAt(top);
  let contentHeight = height;
  let position = { visibility: 'hidden' };
  let setup,
    cleanup,
    observer,
    updates = 0;
  const closed = [];
  const insideAnchor = new Node(),
    insidePanel = new Node();
  const anchor = {
    getBoundingClientRect: () => anchorRect,
    contains: (target) => target === insideAnchor,
  };
  const renderedHeight = () =>
    Math.min(contentHeight, position.maxHeight ?? 776);
  const panel = {
    style: {},
    getBoundingClientRect: () => ({
      width: cover
        ? Math.min(Number.parseFloat(panel.style.width), cover.maxWidth)
        : 720,
      height: renderedHeight(),
    }),
    get scrollHeight() {
      return contentHeight - 2;
    },
    get offsetHeight() {
      return renderedHeight();
    },
    get clientHeight() {
      return renderedHeight() - 2;
    },
    contains: (target) => target === insidePanel,
  };
  // useAnchoredPopover's refs in call order: anchor, panel, cover option.
  const refs = [
    { current: anchor },
    { current: panel },
    { current: undefined },
  ];
  let refIndex = 0;
  const hooks = {
    useId: () => 'test-popover',
    useRef: () => refs[refIndex++],
    useState: () => [
      position,
      (next) => {
        const value = typeof next === 'function' ? next(position) : next;
        if (value !== position) updates++;
        position = value;
      },
    ],
    useLayoutEffect: (effect) => {
      setup = effect;
    },
  };
  class ResizeObserver {
    constructor(callback) {
      this.callback = callback;
      observer = this;
    }
    observe(node) {
      assert.equal(node, panel);
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  const { useAnchoredPopover } = load(
    '../src/hooks/useAnchoredPopover.ts',
    {
      react: hooks,
      '../utils/anchoredPopoverPlacement': placementModule,
    },
    {
      document,
      window,
      Node,
      CustomEvent,
      ResizeObserver,
      getComputedStyle: (element) =>
        element === panel ? (cover?.panelStyle ?? {}) : cover.targetStyle,
    },
  );
  // biome-ignore lint/correctness/useHookAtTopLevel: The harness stands in for React and calls the hook directly.
  useAnchoredPopover(
    true,
    (restoreFocus) => closed.push(restoreFocus),
    align,
    false,
    cover ? { cover: () => cover.target } : undefined,
  );
  cleanup = setup();
  return {
    document,
    window,
    closed,
    insideAnchor,
    insidePanel,
    observer,
    get position() {
      return position;
    },
    get updates() {
      return updates;
    },
    resizePanel(height) {
      contentHeight = height;
      observer.callback();
    },
    moveAnchor(top) {
      anchorRect = anchorAt(top);
      window.dispatchEvent(new Event('scroll'));
    },
    resizeViewport(height) {
      window.innerHeight = height;
      window.dispatchEvent(new Event('resize'));
    },
    assertSeparate() {
      return assertSeparate(
        anchorRect,
        { width: 720, height: contentHeight },
        position,
        { width: window.innerWidth, height: window.innerHeight },
      );
    },
    dispatch(type, properties) {
      const event = new Event(type, { cancelable: true });
      for (const [key, value] of Object.entries(properties))
        Object.defineProperty(event, key, { value });
      document.dispatchEvent(event);
      return event;
    },
    cleanup: () => cleanup(),
  };
}

test('loading preview grows above without covering its link or oscillating after constraint', () => {
  const h = hookHarness();
  assert.equal(h.position.top, 530, 'loading state fits below');
  h.assertSeparate();
  h.resizePanel(1200);
  assert.equal(h.position.top, 12);
  assert.equal(h.position.maxHeight, 482);
  h.assertSeparate();
  const settled = h.position,
    updates = h.updates;
  for (let i = 0; i < 10; i++) h.observer.callback();
  assert.equal(
    h.position,
    settled,
    'observer measurements retain the same placement object',
  );
  assert.equal(
    h.updates,
    updates,
    'no redundant state updates or size feedback loop',
  );
  h.resizePanel(180);
  assert.equal(h.position.top, 530, 'shrinking content may fit below again');
  h.assertSeparate();
  h.cleanup();
});

test('chart growth on the lower side stays below and uses its own scroll area', () => {
  const h = hookHarness({ top: 250 });
  h.resizePanel(1600);
  assert.equal(h.position.top, 280);
  assert.equal(h.position.maxHeight, 508);
  h.assertSeparate();
  for (let i = 0; i < 10; i++) h.observer.callback();
  assert.equal(h.position.top, 280);
  h.assertSeparate();
  h.cleanup();
});

test('viewport resize and captured scroll recalculate room; offscreen anchors dismiss', () => {
  const h = hookHarness({ height: 1200 });
  h.resizeViewport(1000);
  assert.equal(h.position.maxHeight, 482);
  h.assertSeparate();
  h.moveAnchor(100);
  assert.equal(h.position.top, 130);
  assert.equal(h.position.maxHeight, 858);
  h.assertSeparate();
  h.resizeViewport(600);
  assert.equal(h.position.maxHeight, 458);
  h.assertSeparate();
  h.moveAnchor(-30);
  assert.deepEqual(h.closed, [undefined]);
  h.moveAnchor(601);
  assert.deepEqual(h.closed, [undefined, undefined]);
  h.cleanup();
});

test('outside click, Escape focus request, other-popover dismissal and cleanup are preserved', () => {
  const h = hookHarness({ align: 'end' });
  h.dispatch('pointerdown', { target: h.insideAnchor });
  h.dispatch('pointerdown', { target: h.insidePanel });
  h.dispatch('keydown', { key: 'ArrowDown' });
  h.dispatch('polypbase:popover-open', { detail: 'test-popover' });
  assert.deepEqual(h.closed, []);
  h.dispatch('pointerdown', { target: new (class {})() });
  assert.deepEqual(h.closed, [], 'non-Node targets are ignored');
  h.dispatch('pointerdown', {
    target: Object.create(Object.getPrototypeOf(h.insideAnchor)),
  });
  assert.deepEqual(h.closed, [undefined]);
  assert.equal(h.dispatch('keydown', { key: 'Escape' }).defaultPrevented, true);
  h.dispatch('polypbase:popover-open', { detail: 'another-popover' });
  assert.deepEqual(h.closed, [undefined, true, undefined]);
  h.cleanup();
  assert.equal(h.observer.disconnected, true);
  const position = h.position;
  h.resizeViewport(600);
  h.moveAnchor(100);
  h.dispatch('keydown', { key: 'Escape' });
  h.dispatch('polypbase:popover-open', { detail: 'another-popover' });
  assert.equal(h.position, position);
  assert.deepEqual(h.closed, [undefined, true, undefined]);
});

const cover = (targetTop, maxWidth = 720) => ({
  maxWidth,
  target: {
    getBoundingClientRect: () => ({
      top: targetTop,
      bottom: targetTop + 60,
      left: 600,
      right: 1200,
    }),
  },
  // A comment block after a 32 px gap and its 1 px separator.
  targetStyle: {
    paddingLeft: '32px',
    borderLeftWidth: '1px',
    paddingRight: '0px',
    borderRightWidth: '0px',
    paddingTop: '0px',
    borderTopWidth: '0px',
  },
  panelStyle: {
    paddingLeft: '16px',
    borderLeftWidth: '1px',
    paddingRight: '16px',
    borderRightWidth: '1px',
    paddingTop: '16px',
    borderTopWidth: '1px',
  },
});

test('cover placement opens over the element, takes its width and stays inside the window', () => {
  const h = hookHarness({ top: 100, height: 200, cover: cover(100) });
  // Content box 633..1200 (567 px) plus the panel's 17 px insets each side.
  assert.equal(h.position.width, 601);
  assert.equal(h.position.left, 616);
  assert.equal(h.position.top, 83);
  assert.equal(h.position.visibility, 'visible');
  h.cleanup();

  const capped = hookHarness({ top: 100, height: 200, cover: cover(100, 400) });
  assert.equal(capped.position.width, 601, 'the CSS max-width clamps it');
  assert.equal(capped.position.left, 616);
  capped.cleanup();

  // Near the bottom of a short window the whole panel moves up into view.
  const low = hookHarness({ top: 700, height: 300, cover: cover(700) });
  assert.equal(low.position.top, 800 - 12 - 300);
  assert.ok(low.position.top + 300 <= 800 - 12);
  low.cleanup();

  // A panel taller than the window keeps the top margin and scrolls.
  const tall = hookHarness({ top: 300, height: 1200, cover: cover(300) });
  assert.equal(tall.position.top, 12);
  assert.equal(tall.position.maxHeight, 776);
  tall.cleanup();
});

test('cover placement keeps the panel inside the window width', () => {
  const place = placementModule.getCoverPopoverPlacement;
  assert.deepEqual(
    {
      ...place({ left: 1000, top: 40 }, { width: 400, height: 100 }, viewport),
    },
    { left: 1280 - 400 - 12, top: 40, maxHeight: 776 },
  );
  assert.deepEqual(
    { ...place({ left: -20, top: -5 }, { width: 400, height: 100 }, viewport) },
    { left: 12, top: 12, maxHeight: 776 },
  );
});

test('without the cover option the panel never gets a width', () => {
  const h = hookHarness({ top: 500, height: 220 });
  assert.equal(h.position.width, undefined);
  h.cleanup();
});

test('cover placement shifts left when the element would overflow the window', () => {
  const wide = cover(100);
  wide.target.getBoundingClientRect = () => ({
    top: 100,
    bottom: 160,
    left: 600,
    right: 1300,
  });
  const h = hookHarness({ top: 100, height: 200, cover: wide });
  assert.equal(h.position.width, 701);
  assert.equal(h.position.left, 1280 - 701 - 12);
  h.cleanup();
});
