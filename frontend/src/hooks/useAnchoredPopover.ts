import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

import {
  getAnchoredPopoverPlacement,
  getCoverPopoverPlacement,
} from '../utils/anchoredPopoverPlacement';

const OPEN_EVENT = 'polypbase:popover-open';

export type AnchoredPopoverOptions = {
  /**
   * Opens the panel over this element instead of beside the trigger: the
   * panel's content box starts where the element's content box starts and
   * takes its width (the panel's own max-width still applies). The trigger
   * keeps the dismissal rules. Without it, placement is unchanged.
   */
  cover?: () => HTMLElement | null;
};

function px(value: string) {
  return Number.parseFloat(value) || 0;
}

export function useAnchoredPopover<T extends HTMLElement>(
  isOpen: boolean,
  onClose: (restoreFocus?: boolean) => void,
  align: 'start' | 'end' = 'start',
  restoreFocusOnOutside = false,
  options: AnchoredPopoverOptions = {},
) {
  const id = useId();
  const anchorRef = useRef<T | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Read at placement time, so a new callback identity never reopens it.
  const coverRef = useRef(options.cover);
  coverRef.current = options.cover;
  const [position, setPosition] = useState<CSSProperties>({
    visibility: 'hidden',
  });

  useLayoutEffect(() => {
    if (!isOpen) return;
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;

    function placePanel() {
      if (!anchor || !panel) return;
      const rect = anchor.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        onClose();
        return;
      }
      const coverTarget = coverRef.current?.();
      let coverOrigin: { left: number; top: number } | null = null;
      let coverWidth: number | undefined;
      if (coverTarget) {
        const target = coverTarget.getBoundingClientRect();
        const targetStyle = getComputedStyle(coverTarget);
        const panelStyle = getComputedStyle(panel);
        const insetStart =
          px(panelStyle.paddingLeft) + px(panelStyle.borderLeftWidth);
        const insetEnd =
          px(panelStyle.paddingRight) + px(panelStyle.borderRightWidth);
        const contentLeft =
          target.left +
          px(targetStyle.paddingLeft) +
          px(targetStyle.borderLeftWidth);
        const contentRight =
          target.right -
          px(targetStyle.paddingRight) -
          px(targetStyle.borderRightWidth);
        coverWidth = Math.round(
          contentRight - contentLeft + insetStart + insetEnd,
        );
        // Measure with the final width; the panel's max-width clamps it.
        panel.style.width = `${coverWidth}px`;
        coverOrigin = {
          left: contentLeft - insetStart,
          top:
            target.top +
            px(targetStyle.paddingTop) +
            px(targetStyle.borderTopWidth) -
            px(panelStyle.paddingTop) -
            px(panelStyle.borderTopWidth),
        };
      }
      const { width, height } = panel.getBoundingClientRect();
      // Keep using the full content height after maxHeight constrains the panel,
      // otherwise ResizeObserver can flip it back to the smaller side repeatedly.
      const contentHeight = Math.max(
        height,
        panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
      );
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const placement = coverOrigin
        ? {
            ...getCoverPopoverPlacement(
              coverOrigin,
              { width, height: contentHeight },
              viewport,
            ),
            width: coverWidth,
          }
        : getAnchoredPopoverPlacement(
            rect,
            { width, height: contentHeight },
            viewport,
            align,
          );
      setPosition((current) =>
        current.left === placement.left &&
        current.top === placement.top &&
        current.maxHeight === placement.maxHeight &&
        current.width === (placement as CSSProperties).width &&
        current.visibility === 'visible'
          ? current
          : { ...placement, visibility: 'visible' },
      );
    }

    function handleOutside(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !anchor?.contains(event.target) &&
        !panel?.contains(event.target)
      ) {
        onClose();
        if (restoreFocusOnOutside) {
          // Let the pointer transfer focus to its actual destination first.
          requestAnimationFrame(() => {
            if (document.activeElement === document.body && anchor?.isConnected)
              anchor.focus();
          });
        }
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    }
    function handleOtherPopover(event: Event) {
      if ((event as CustomEvent<string>).detail !== id) onClose();
    }

    // Menus and previews share dismissal, but never lock the page like a modal.
    document.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: id }));
    document.addEventListener(OPEN_EVENT, handleOtherPopover);
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleEscape, true);
    window.addEventListener('resize', placePanel);
    window.addEventListener('scroll', placePanel, true);
    const observer = new ResizeObserver(placePanel);
    observer.observe(panel);
    placePanel();
    return () => {
      observer.disconnect();
      document.removeEventListener(OPEN_EVENT, handleOtherPopover);
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleEscape, true);
      window.removeEventListener('resize', placePanel);
      window.removeEventListener('scroll', placePanel, true);
    };
  }, [align, id, isOpen, onClose, restoreFocusOnOutside]);

  return { anchorRef, panelRef, position, id };
}
