import type { CSSProperties } from 'react';
import { createTranslator } from '../i18n';
import '../labo/colors.css';
import '../labo/tokens.css';
import palette from '../labo/colors.css?raw';
import { measurePairs, readPalette, statuses } from '../labo/contrast.mjs';
import styles from './Styleguide.module.css';

const languages = ['fr', 'en', 'ja'] as const;
const typeScale = ['title', 'heading', 'body', 'label', 'caption'];
const spacing = [1, 2, 3, 4, 6, 8, 12];
const radii = ['small', 'control', 'panel', 'pill'];

function specimen(value: string): CSSProperties {
  return { '--ln-specimen': `var(--ln-${value})` } as CSSProperties;
}

export default function Styleguide() {
  const dark = new URLSearchParams(location.search).get('theme') === 'dark';
  const theme = dark ? 'labo-dark' : 'labo-light';
  const colors = readPalette(palette, theme);
  const contrast = measurePairs(colors);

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
