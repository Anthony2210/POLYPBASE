import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../../i18n';
import {
  EmptyState,
  InlineError,
  ListRefreshIndicator,
  LoadingBlock,
  LoadingState,
  PageError,
  RouteErrorBoundary,
  SessionExpiredScreen,
  StaleDataBanner,
} from './index';

const t = createTranslator('fr');

function InlineErrorFocusHarness() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [failed, setFailed] = useState(true);
  return (
    <section>
      <h2 ref={headingRef} tabIndex={-1}>
        Température
      </h2>
      {failed ? (
        <InlineError
          title={t('commonTemperatureUnavailableTitle')}
          message={t('commonRequestFailed')}
          retryLabel={t('commonRetry')}
          onRetry={() => setFailed(false)}
          focusAfterRetryRef={headingRef}
        />
      ) : (
        <p>21.5 °C</p>
      )}
    </section>
  );
}

function StaleBannerFocusHarness() {
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const [stale, setStale] = useState(true);
  return (
    <div>
      <h2 ref={listHeadingRef} tabIndex={-1}>
        Inventaire
      </h2>
      {stale ? (
        <StaleDataBanner
          updatedAt={new Date(2026, 11, 14, 14, 5)}
          locale="fr-FR"
          onRetry={() => setStale(false)}
          focusAfterRetryRef={listHeadingRef}
          t={t}
        />
      ) : null}
    </div>
  );
}

function ConditionalCrash({ shouldCrash }: { shouldCrash: () => boolean }) {
  if (shouldCrash()) throw new Error('boom');
  return <p>Contenu rétabli</p>;
}

function RouteBoundaryShell({ shouldCrash }: { shouldCrash: () => boolean }) {
  const [route, setRoute] = useState('/zones');
  return (
    <div>
      <nav aria-label="Menu">
        <button type="button" onClick={() => setRoute('/')}>
          Accueil
        </button>
      </nav>
      <RouteErrorBoundary resetKey={route} onGoHome={() => setRoute('/')} t={t}>
        {route === '/zones' ? (
          <ConditionalCrash shouldCrash={shouldCrash} />
        ) : (
          <p>Page accueil</p>
        )}
      </RouteErrorBoundary>
    </div>
  );
}

describe('shared state components', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('LoadingState and LoadingBlock', () => {
    it('delays visual blocks by 150 ms and prevents flicker for fast loads', () => {
      vi.useFakeTimers();
      const { container, rerender } = render(
        <LoadingState isLoading label="Chargement..." shape="row" count={3} />,
      );

      const status = screen.getByRole('status');
      expect(status.getAttribute('aria-busy')).toBe('true');
      expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(
        0,
      );

      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(
        0,
      );

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(
        3,
      );
      expect(status.textContent).toContain('Chargement...');

      rerender(
        <LoadingState
          isLoading={false}
          label="Chargement..."
          shape="row"
          count={3}
        />,
      );
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('renders custom shaped blocks when provided as children', () => {
      const { container } = render(
        <LoadingState isLoading delayMs={0} label="Chargement">
          <LoadingBlock shape="heading" />
          <LoadingBlock shape="chart" />
        </LoadingState>,
      );

      expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(
        2,
      );
    });
  });

  describe('InlineError', () => {
    it('renders icon, title, message, retry button and moves focus sensibly after retry resolves', () => {
      render(<InlineErrorFocusHarness />);

      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Température indisponible');
      expect(alert.textContent).toContain(t('commonRequestFailed'));

      const retryButton = screen.getByRole('button', { name: 'Réessayer' });
      expect(retryButton.getAttribute('type')).toBe('button');

      fireEvent.click(retryButton);
      expect(screen.getByText('21.5 °C')).toBeDefined();
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Température' }),
      );
    });
  });

  describe('EmptyState', () => {
    it('offers the action only when canAct is true', () => {
      const onCreate = vi.fn();
      const { rerender } = render(
        <EmptyState
          title="Aucune boîte"
          description="Ajoutez une première boîte."
          action={{ label: 'Nouvelle boîte', onClick: onCreate }}
          canAct={false}
        />,
      );

      expect(screen.getByText('Aucune boîte')).toBeDefined();
      expect(
        screen.queryByRole('button', { name: 'Nouvelle boîte' }),
      ).toBeNull();

      rerender(
        <EmptyState
          title="Aucune boîte"
          description="Ajoutez une première boîte."
          action={{ label: 'Nouvelle boîte', onClick: onCreate }}
          canAct
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Nouvelle boîte' }));
      expect(onCreate).toHaveBeenCalledTimes(1);
    });

    it('renders filtered-empty state with clear filters action', () => {
      const onClear = vi.fn();
      render(
        <EmptyState
          variant="filtered"
          title="Aucun résultat"
          action={{ label: t('commonClearFilters'), onClick: onClear }}
        />,
      );

      fireEvent.click(
        screen.getByRole('button', { name: 'Effacer les filtres' }),
      );
      expect(onClear).toHaveBeenCalledTimes(1);
    });
  });

  describe('ListRefreshIndicator', () => {
    it('keeps previous rows visible and marks container aria-busy during refresh', () => {
      vi.useFakeTimers();
      render(
        <ListRefreshIndicator isRefreshing label="Chargement...">
          <p>DEMO-AAU-1.001</p>
        </ListRefreshIndicator>,
      );

      expect(screen.getByText('DEMO-AAU-1.001')).toBeDefined();
      const busyContainer = screen
        .getByText('DEMO-AAU-1.001')
        .closest('[aria-busy="true"]');
      expect(busyContainer).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.getByRole('status').textContent).toBe('Chargement...');
    });
  });

  describe('StaleDataBanner', () => {
    it('displays the HH:MM timestamp and retries with focus restoration', () => {
      render(<StaleBannerFocusHarness />);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('La liste affichée date de 14:05');

      fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Inventaire' }),
      );
    });
  });

  describe('PageError and RouteErrorBoundary', () => {
    it('catches route errors inside the page, retries, and resets on navigation', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let crash = true;

      render(<RouteBoundaryShell shouldCrash={() => crash} />);

      // Main menu remains usable while the page error is displayed.
      expect(screen.getByRole('navigation', { name: 'Menu' })).toBeDefined();
      expect(screen.getByRole('alert').textContent).toContain(
        'Page indisponible',
      );
      expect(screen.getByText('boom')).toBeDefined();

      // Retry re-renders the route in-place.
      crash = false;
      fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
      expect(screen.getByText('Contenu rétabli')).toBeDefined();

      // Changing resetKey clears the boundary automatically.
      crash = true;
      const { rerender } = render(
        <RouteErrorBoundary resetKey="/broken" onGoHome={vi.fn()} t={t}>
          <ConditionalCrash shouldCrash={() => crash} />
        </RouteErrorBoundary>,
      );
      expect(screen.getByRole('alert')).toBeDefined();

      rerender(
        <RouteErrorBoundary resetKey="/other" onGoHome={vi.fn()} t={t}>
          <p>Autre page</p>
        </RouteErrorBoundary>,
      );
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('Autre page')).toBeDefined();
    });

    it('renders PageError with Retry and Go to home buttons', () => {
      const onRetry = vi.fn();
      const onGoHome = vi.fn();
      render(<PageError onRetry={onRetry} onGoHome={onGoHome} t={t} />);

      fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Aller à l’accueil' }),
      );
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onGoHome).toHaveBeenCalledTimes(1);
    });
  });

  describe('SessionExpiredScreen', () => {
    it('renders session expired title and triggers reconnect callback', () => {
      const onReconnect = vi.fn();
      render(<SessionExpiredScreen onReconnect={onReconnect} t={t} />);

      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Votre session a expiré');
      fireEvent.click(screen.getByRole('button', { name: 'Se reconnecter' }));
      expect(onReconnect).toHaveBeenCalledTimes(1);
    });
  });
});
