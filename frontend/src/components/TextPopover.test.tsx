import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { TextPopover } from './TextPopover';

// jsdom lacks ResizeObserver, which the popover placement observes.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(cleanup);

function open(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.getByRole('dialog');
}

describe('TextPopover', () => {
  it('keeps the note bubble as it is without options', () => {
    render(
      <TextPopover
        label="Observation"
        closeLabel="Fermer"
        text={'Synthetic note.\nSecond line.'}
        meta="Demo ADMIN, 2 mars 2020"
        icon={<span>icon</span>}
      />,
    );
    const dialog = open('Observation');
    expect(dialog.className).toMatch(/anchored-popover/);
    expect(dialog.className).not.toMatch(/reading/);
    expect(dialog.getAttribute('aria-label')).toBe('Observation');
    expect(dialog.querySelector('strong')?.textContent).toBe('Observation');
    const [text, meta] = dialog.querySelectorAll('p');
    expect(text.textContent).toBe('Synthetic note.\nSecond line.');
    expect(text.hasAttribute('tabindex')).toBe(false);
    expect(meta.textContent).toBe('Demo ADMIN, 2 mars 2020');
    expect(dialog.style.width).toBe('');
  });

  it('shows a custom header, keeps the label as the accessible name only, and scrolls a long text from the keyboard', () => {
    const scroll = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(600);
    const client = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(260);
    try {
      render(
        <TextPopover
          label="Dernière observation"
          closeLabel="Fermer"
          text="Synthetic long comment."
          header={<span>Demo LAB</span>}
          variant="reading"
          panelClassName="owner-panel"
          trigger={{ content: 'Voir plus', className: 'more' }}
        />,
      );
      const dialog = open('Voir plus');
      expect(dialog.getAttribute('aria-label')).toBe('Dernière observation');
      expect(screen.queryByText('Dernière observation')).toBeNull();
      expect(screen.getByText('Demo LAB')).toBeDefined();
      expect(dialog.className).toMatch(/reading/);
      expect(dialog.classList.contains('owner-panel')).toBe(true);
      const text = dialog.querySelector('p') as HTMLElement;
      expect(text.getAttribute('tabindex')).toBe('0');
      expect(dialog.getAttribute('aria-describedby')).toBe(text.id);
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });

  it('gives a short reading text no extra keyboard stop', () => {
    render(
      <TextPopover
        label="Dernière observation"
        closeLabel="Fermer"
        text="Short."
        variant="reading"
        trigger={{ content: 'Voir plus', className: 'more' }}
      />,
    );
    const dialog = open('Voir plus');
    expect(dialog.querySelector('p')?.hasAttribute('tabindex')).toBe(false);
  });

  it('keeps one bubble open at a time and returns focus on Escape', () => {
    render(
      <>
        <TextPopover
          label="First"
          closeLabel="Fermer"
          text="First text."
          variant="reading"
          trigger={{ content: 'Voir plus 1', className: 'more' }}
        />
        <TextPopover
          label="Second"
          closeLabel="Fermer"
          text="Second text."
          icon={<span>icon</span>}
        />
      </>,
    );
    open('Voir plus 1');
    fireEvent.click(screen.getByRole('button', { name: 'Second' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe(
      'Second',
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Second' }),
    );
  });
});
