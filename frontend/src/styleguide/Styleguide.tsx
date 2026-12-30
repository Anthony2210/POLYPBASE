import { type CSSProperties, useState } from 'react';
import Checkbox from '../components/Checkbox';
import StatusTimeline, {
  type StatusTimelineData,
} from '../components/StatusTimeline';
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
} from '../components/states';
import { createTranslator } from '../i18n';
import '../labo/colors.css';
import '../labo/tokens.css';
import palette from '../labo/colors.css?raw';
import { measurePairs, readPalette, statuses } from '../labo/contrast.mjs';
import { SortableHeadersSpecimen } from './SortableHeadersSpecimen';
import styles from './Styleguide.module.css';

const languages = ['fr', 'en', 'ja'] as const;
const typeScale = ['title', 'heading', 'body', 'label', 'caption'];
const spacing = [1, 2, 3, 4, 6, 8, 12];
const radii = ['small', 'control', 'panel', 'pill'];

const timelineSpecimens: { title: string; timeline: StatusTimelineData }[] = [
  {
    title: 'Stopped, then restarted',
    timeline: {
      segments: [
        { status: 'active', location: 'Incubator A' },
        { status: 'stopped' },
        { status: 'active', location: 'Incubator B, upper shelf, rack 4' },
      ],
      changes: ['2026-03-02', '2026-03-03'],
    },
  },
  {
    title: 'Unknown, then active',
    timeline: {
      segments: [
        { status: 'unknown' },
        { status: 'active', location: 'Incubator A' },
      ],
      changes: ['2025-11-18'],
    },
  },
  {
    title: 'Date still to choose',
    timeline: {
      segments: [
        { status: 'active', location: 'Incubator A' },
        { status: 'stopped' },
      ],
      changes: [null],
    },
  },
  {
    title: 'Single period',
    timeline: {
      segments: [{ status: 'active', location: 'Incubator A' }],
      changes: [],
    },
  },
];

/** Compact pairs, as the movement dialogs show them: caption on the left. */
const compactSpecimens: {
  title: string;
  before: StatusTimelineData;
  after: StatusTimelineData;
}[] = [
  {
    title: 'Compact, a removed movement',
    before: {
      segments: [
        { status: 'active', location: 'Incubator A' },
        { status: 'active', location: 'Incubator B' },
        { status: 'active', location: 'Incubator C' },
      ],
      changes: [{ date: '2026-09-07', removed: true }, '2026-10-05'],
    },
    after: {
      segments: [
        { status: 'active', location: 'Incubator A' },
        { status: 'active', location: 'Incubator C' },
      ],
      changes: ['2026-10-05'],
    },
  },
  {
    title: 'Compact, a long name and a tracking end',
    before: {
      segments: [
        { status: 'active', location: 'Incubator B, upper shelf, rack 4' },
        { status: 'active', location: 'Incubator A' },
        { status: 'stopped' },
      ],
      changes: [{ date: '2026-03-02', removed: true }, '2026-04-06'],
    },
    after: {
      segments: [
        { status: 'active', location: 'Incubator B, upper shelf, rack 4' },
        { status: 'stopped' },
      ],
      changes: ['2026-04-06'],
    },
  },
];

function SpecimenCrash(): never {
  throw new Error('Synthetic route render error for styleguide verification.');
}

function specimen(value: string): CSSProperties {
  return { '--ln-specimen': `var(--ln-${value})` } as CSSProperties;
}

export default function Styleguide() {
  const dark = new URLSearchParams(location.search).get('theme') === 'dark';
  const theme = dark ? 'labo-dark' : 'labo-light';
  const colors = readPalette(palette, theme);
  const contrast = measurePairs(colors);
  const stateT = createTranslator('fr');
  const [demoLoading, setDemoLoading] = useState(true);
  const [demoChecked, setDemoChecked] = useState(true);
  const [demoRefreshing, setDemoRefreshing] = useState(true);
  const [demoCanAct, setDemoCanAct] = useState(true);
  const [demoRetryCount, setDemoRetryCount] = useState(0);
  const [demoCrash, setDemoCrash] = useState(false);
  const [demoRouteKey, setDemoRouteKey] = useState('specimen-route-1');

  return (
    <main className={styles.guide} data-theme={theme} lang="en">
      <div className={styles.frame}>
        <header className={styles.header}>
          <div>
            <p className={styles.eyebrow}>Development specimens</p>
            <h1>Labo net styleguide</h1>
            <p>
              Design roles and controls for everyday laboratory work. Synthetic
              examples only.
            </p>
          </div>
          <nav aria-label="Specimen theme" className={styles.row}>
            <a
              className={styles.control}
              href="/styleguide"
              aria-current={!dark ? 'page' : undefined}
            >
              Light
            </a>
            <a
              className={styles.control}
              href="/styleguide?theme=dark"
              aria-current={dark ? 'page' : undefined}
            >
              Dark
            </a>
          </nav>
        </header>

        <section>
          <h2>Measurements and targets</h2>
          <div className={styles.grid}>
            {[0, null].map((value) => (
              <div
                className={styles.panel}
                key={value === null ? 'missing' : 'zero'}
              >
                <label className={styles.field}>
                  {value === null ? 'No reading' : 'Recorded count'}
                  <input
                    className={styles.control}
                    readOnly
                    inputMode="numeric"
                    value={value ?? ''}
                  />
                </label>
                <p className={styles.summary}>Summary: {value ?? '—'}</p>
              </div>
            ))}
            <div className={styles.panel}>
              <p>Tab to a field or theme link to see the focus ring.</p>
              <div className={styles.row}>
                <span
                  className={styles.target}
                  style={specimen('target-standard')}
                >
                  40 px
                </span>
                <span
                  className={styles.target}
                  style={specimen('target-touch')}
                >
                  48 px
                </span>
              </div>
            </div>
          </div>
        </section>

        <section>
          <h2>Form controls</h2>
          <div className={styles.grid}>
            <div className={styles.panel}>
              <p className={styles.eyebrow}>Checkbox</p>
              <Checkbox
                label="Recorded count"
                secondary="Optional detail below the label"
                checked={demoChecked}
                onChange={setDemoChecked}
              />
            </div>
            <div className={styles.panel}>
              <p className={styles.eyebrow}>Indeterminate</p>
              <Checkbox
                label="Partial selection"
                checked={false}
                indeterminate
                onChange={() => undefined}
              />
            </div>
            <div className={styles.panel}>
              <p className={styles.eyebrow}>Disabled</p>
              <Checkbox
                label="Disabled"
                checked
                disabled
                onChange={() => undefined}
              />
            </div>
          </div>
        </section>

        <SortableHeadersSpecimen />

        <section>
          <h2>Status and information</h2>
          <ul className={styles.statuses}>
            {statuses.map((status) => {
              const pair = contrast.find(
                ({ foreground, background }) =>
                  foreground === status && background === `${status}-surface`,
              );
              return (
                <li
                  className={styles.status}
                  key={status}
                  style={{
                    color: `var(--ln-${status})`,
                    background: `var(--ln-${status}-surface)`,
                  }}
                >
                  <strong>{status}</strong> {pair?.ratio.toFixed(2)}:1
                </li>
              );
            })}
          </ul>
        </section>

        <section>
          <h2>Type and language</h2>
          <div className={styles.grid}>
            <ul className={styles.panel}>
              {typeScale.map((role) => (
                <li
                  key={role}
                  className={styles.type}
                  style={specimen(`type-${role}`)}
                >
                  {role} 0123456789
                </li>
              ))}
              <li className={styles.summary}>
                Regular / <span className={styles.medium}>medium</span> /{' '}
                <strong>semibold</strong> / <b>bold</b>
              </li>
            </ul>
            {languages.map((language) => {
              const t = createTranslator(language);
              return (
                <div key={language} className={styles.panel}>
                  <p className={styles.eyebrow}>{language.toUpperCase()}</p>
                  <p lang={language}>
                    {t('boxInventoryBatchActiveWarning')}{' '}
                    {t('boxInventoryBatchInactiveHistoryText')}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        <section>
          <h2>Spacing, corners and elevation</h2>
          <div className={styles.grid}>
            <ul className={styles.panel} aria-label="Spacing scale">
              {spacing.map((step) => (
                <li className={styles.spacing} key={step}>
                  <span style={specimen(`space-${step}`)} aria-hidden="true" />{' '}
                  <code>space-{step}</code>
                </li>
              ))}
            </ul>
            <ul className={styles.panel} aria-label="Corner radii">
              {radii.map((radius) => (
                <li
                  className={styles.corner}
                  key={radius}
                  style={specimen(`radius-${radius}`)}
                >
                  {radius}
                </li>
              ))}
            </ul>
            <div className={styles.panel}>
              <div className={styles.overlay}>
                Overlay surface and elevation
              </div>
            </div>
          </div>
        </section>

        <section>
          <h2>Shared state components</h2>
          <div className={styles.grid}>
            <div className={styles.panel}>
              <p className={styles.eyebrow}>Loading (150 ms delay)</p>
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.control}
                  onClick={() => setDemoLoading((value) => !value)}
                >
                  {demoLoading ? 'Stop loading' : 'Start loading'}
                </button>
              </div>
              <LoadingState isLoading={demoLoading} label={stateT('loading')}>
                <LoadingBlock shape="heading" />
                <LoadingBlock shape="text" />
                <LoadingBlock shape="row" />
              </LoadingState>
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Inline error</p>
              <InlineError
                title={stateT('commonTemperatureUnavailableTitle')}
                message={stateT('commonRequestFailed')}
                retryLabel={stateT('commonRetry')}
                onRetry={() => setDemoRetryCount((count) => count + 1)}
              />
              <p className={styles.summary}>Retries: {demoRetryCount}</p>
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Empty state (permission-gated)</p>
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.control}
                  onClick={() => setDemoCanAct((value) => !value)}
                >
                  {demoCanAct ? 'Account can act' : 'Read-only account'}
                </button>
              </div>
              <EmptyState
                title={stateT('boxInventoryNoBoxesTitle')}
                description={stateT('boxInventoryNoBoxesText')}
                canAct={demoCanAct}
                action={{
                  label: stateT('createBoxNew'),
                  onClick: () => undefined,
                  variant: 'primary',
                }}
              />
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Filtered empty state</p>
              <EmptyState
                variant="filtered"
                title={stateT('boxInventoryEmptyTitle')}
                description={stateT('boxInventoryEmptyText')}
                action={{
                  label: stateT('commonClearFilters'),
                  onClick: () => undefined,
                }}
              />
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>List refresh (dimmed rows + bar)</p>
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.control}
                  onClick={() => setDemoRefreshing((value) => !value)}
                >
                  {demoRefreshing ? 'Finish refresh' : 'Trigger refresh'}
                </button>
              </div>
              <ListRefreshIndicator
                isRefreshing={demoRefreshing}
                label={stateT('loading')}
              >
                <p>DEMO-AAU-1.001 — Aurelia aurita — 0 polyps</p>
                <p>DEMO-AAU-1.002 — Aurelia aurita — 14 polyps</p>
              </ListRefreshIndicator>
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Stale data banner</p>
              <StaleDataBanner
                updatedAt={new Date(2026, 11, 14, 14, 5)}
                locale="fr-FR"
                onRetry={() => setDemoRetryCount((count) => count + 1)}
                t={stateT}
              />
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Page error &amp; route boundary</p>
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.control}
                  onClick={() => setDemoCrash(true)}
                >
                  Trigger render error
                </button>
                <button
                  type="button"
                  className={styles.control}
                  onClick={() => {
                    setDemoCrash(false);
                    setDemoRouteKey(`specimen-route-${Date.now()}`);
                  }}
                >
                  Simulate navigation
                </button>
              </div>
              <RouteErrorBoundary
                resetKey={demoRouteKey}
                onGoHome={() => {
                  setDemoCrash(false);
                  setDemoRouteKey('specimen-home');
                }}
                onRetry={() => setDemoCrash(false)}
                t={stateT}
              >
                {demoCrash ? (
                  <SpecimenCrash />
                ) : (
                  <PageError
                    onRetry={() => setDemoRetryCount((count) => count + 1)}
                    onGoHome={() => undefined}
                    t={stateT}
                  />
                )}
              </RouteErrorBoundary>
            </div>

            <div className={styles.panel}>
              <p className={styles.eyebrow}>Session expired</p>
              <SessionExpiredScreen onReconnect={() => undefined} t={stateT} />
            </div>
          </div>
        </section>

        <section>
          <h2>Status timeline</h2>
          <p>
            Order, not duration: every period gets the same width. Synthetic
            locations; localized words read existing keys.
          </p>
          <div className={styles.grid}>
            {timelineSpecimens.map(({ title, timeline }) => (
              <div className={styles.panel} key={title}>
                <StatusTimeline
                  caption={title}
                  timeline={timeline}
                  t={stateT}
                />
              </div>
            ))}
          </div>
          <div className={styles.grid}>
            {compactSpecimens.map(({ title, before, after }) => (
              <div className={styles.panel} key={title}>
                <p className={styles.eyebrow}>{title}</p>
                <StatusTimeline
                  caption="Before"
                  timeline={before}
                  labels="location"
                  pendingLabel={null}
                  variant="compact"
                  t={stateT}
                />
                <StatusTimeline
                  caption="After"
                  timeline={after}
                  labels="location"
                  pendingLabel={null}
                  variant="compact"
                  t={stateT}
                />
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2>Palette and contrast</h2>
          <ul className={styles.swatches}>
            {[...colors].map(([role, hex]) => (
              <li key={role} className={styles.swatch}>
                <span style={specimen(role)} aria-hidden="true" />
                <code>{role}</code> <span>{hex}</span>
              </li>
            ))}
          </ul>
          <details className={styles.details}>
            <summary>All {contrast.length} checked role pairs</summary>
            <p>WCAG minimums: 4.5:1 for text, 3:1 for non-text marks.</p>
            <table>
              <thead>
                <tr>
                  <th scope="col">Foreground</th>
                  <th scope="col">Background</th>
                  <th scope="col">Ratio</th>
                  <th scope="col">Minimum</th>
                </tr>
              </thead>
              <tbody>
                {contrast.map(({ foreground, background, minimum, ratio }) => (
                  <tr key={`${foreground}/${background}`}>
                    <td>{foreground}</td>
                    <td>{background}</td>
                    <td>{ratio.toFixed(2)}:1</td>
                    <td>{minimum}:1</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </section>
      </div>
    </main>
  );
}
