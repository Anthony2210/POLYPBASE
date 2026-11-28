import assert from 'node:assert/strict';
import test from 'node:test';
import { loadComponent } from './ui-primitives-test-harness.mjs';

const jsx = (type, props) => ({ type, props });
const SegmentedControl = loadComponent('SegmentedControl', {
  'react/jsx-runtime': { jsx, jsxs: jsx },
  './SegmentedControl.module.css': { default: { control: 'control' } },
});

const options = ['Active', 'Inactive', 'All'].map((label) => ({
  value: label.toLowerCase(),
  label,
}));

test('one segment is tabbable and navigation moves focus and selection', () => {
  let selected = 'active';
  let focused = 0;
  const buttons = options.map((_, index) => ({
    focus() {
      focused = index;
    },
    parentElement: { querySelectorAll: () => buttons },
  }));
  const render = () =>
    SegmentedControl({
      label: 'Box status',
      options,
      value: selected,
      onChange(value) {
        selected = value;
      },
    }).props.children;

  function expectSelected(index) {
    const segments = render();
    assert.deepEqual(
      segments.map(({ props }) => props.tabIndex),
      options.map((_, i) => (i === index ? 0 : -1)),
    );
    assert.deepEqual(
      segments.map(({ props }) => props['aria-pressed']),
      options.map((_, i) => i === index),
    );
  }

  expectSelected(0);
  for (const [key, next] of [
    ['ArrowLeft', 2],
    ['ArrowRight', 0],
    ['ArrowRight', 1],
    ['End', 2],
    ['Home', 0],
    ['Tab', 0],
  ]) {
    let prevented = false;
    render()[focused].props.onKeyDown({
      key,
      currentTarget: buttons[focused],
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, key !== 'Tab');
    assert.equal(focused, next);
    expectSelected(next);
  }
  render()[1].props.onClick();
  expectSelected(1);
});
