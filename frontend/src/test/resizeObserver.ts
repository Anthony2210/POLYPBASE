import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** A ResizeObserver that never reports: layout is not measured in jsdom. */
export function stubQuietResizeObserver() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

/**
 * A ResizeObserver that reports only to the nodes it still watches in the
 * page, as browsers do, and a width switch that cuts one label short.
 */
export function resizableLabel(label: string) {
  type Watch = { callback: ResizeObserverCallback; nodes: Element[] };
  const watches = new Set<Watch>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      watch: Watch;
      constructor(callback: ResizeObserverCallback) {
        this.watch = { callback, nodes: [] };
        watches.add(this.watch);
      }
      observe(node: Element) {
        this.watch.nodes.push(node);
      }
      unobserve() {}
      disconnect() {
        watches.delete(this.watch);
      }
    },
  );
  let narrow = false;
  const widths = vi
    .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return narrow && this.textContent === label ? 400 : 0;
    });
  return {
    resize(next: boolean) {
      narrow = next;
      act(() => {
        for (const watch of [...watches])
          if (watch.nodes.some((node) => node.isConnected))
            watch.callback([], {} as ResizeObserver);
      });
    },
    restore: () => widths.mockRestore(),
  };
}
