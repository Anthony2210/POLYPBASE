import { componentStyleText } from './css-module-text.mjs';
import { resolveControlSizes } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { globalSelectorText, locationStylesText } from './css-module-text.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const readSource = (relativePath) =>
  readFileSync(path.join(frontendRoot, relativePath), 'utf8');
const appSource = readSource('src/App.tsx');
const boxSource = readSource('src/components/BoxPage.tsx');
const tokensSource = readSource('src/styles/tokens.css');
const layoutSource = readSource('src/styles/layout.css');
const zonesSource = locationStylesText();
const labelsCss = globalSelectorText(
  readSource('src/components/LabelsView.module.css'),
);
const adminViewSource = readSource('src/components/AdminView.tsx');
const exportsViewSource = readSource('src/components/ExportsView.tsx');
const labelsViewSource = readSource('src/components/LabelsView.tsx');
const overviewViewSource = readSource('src/components/OverviewView.tsx');
const pilotageViewSource = readSource('src/components/PilotageView.tsx');
const profileViewSource = readSource('src/components/ProfileView.tsx');
const zonesViewSource = readSource('src/components/ZonesView.tsx');
const locationsDirectorySource = readSource(
  'src/components/LocationsDirectory.tsx',
);

// Actual outer roots rendered directly by workspace views, plus the immediate
// Administration and Emplacements wrappers that could otherwise re-own their
// page frame. Internal cards, forms, tables, previews and modals are excluded.
const PAGE_ROOT_CLASSES = [
  'admin-panel',
  'admin-workspace',
  'box-page',
  'export-page',
  'labels-page',
  'overview-page',
  'pilotage-flow',
  'profile-page',
  'zone-overview',
  'zone-overview-shell',
  'zone-page',
];
const PAGE_ROOT_SOURCE_BY_CLASS = new Map([
  ['admin-panel', adminViewSource],
  ['admin-workspace', adminViewSource],
  ['box-page', boxSource],
  ['export-page', exportsViewSource],
  ['labels-page', labelsViewSource],
  ['overview-page', overviewViewSource],
  ['pilotage-flow', pilotageViewSource],
  ['profile-page', `${profileViewSource}\n${labelsViewSource}`],
  ['zone-overview', locationsDirectorySource],
  ['zone-overview-shell', locationsDirectorySource],
  ['zone-page', zonesViewSource],
]);
const SHELL_CLASSES = [
  'app-shell',
  'page-heading',
  'workspace',
  'workspace-page',
];
const OUTER_FRAME_OWNERSHIP =
  /(?:^|;)\s*(?:width|max-width|margin|margin-inline)\s*:/;

function listCssFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory()
      ? listCssFiles(entryPath)
      : entryPath.endsWith('.css')
        ? [entryPath]
        : [];
  });
}

const stylesRoot = path.join(frontendRoot, 'src', 'styles');
const styleSheets = listCssFiles(stylesRoot).map((file) => ({
  file: path.relative(frontendRoot, file).replaceAll('\\', '/'),
  source: readFileSync(file, 'utf8'),
}));
const allCss = styleSheets.map(({ source }) => source).join('\n');

// The project does not use CSS nesting. Removing comments prevents a comment
// before a selector from becoming part of that selector in this lightweight
// rule reader; container and media wrappers are naturally skipped because
// their bodies contain nested braces.
function cssRules(source) {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
    ([, selector, declarations]) => ({
      selector: selector.trim(),
      declarations,
    }),
  );
}

function splitTopLevel(value, delimiter = ',') {
  const parts = [];
  let start = 0;
  let parentheses = 0;
  let brackets = 0;
  let quote = null;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '(') parentheses += 1;
    else if (character === ')') parentheses -= 1;
    else if (character === '[') brackets += 1;
    else if (character === ']') brackets -= 1;
    else if (character === delimiter && parentheses === 0 && brackets === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }

  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

function finalCompound(selector) {
  let start = 0;
  let parentheses = 0;
  let brackets = 0;
  let quote = null;
  let escaped = false;

  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '(') parentheses += 1;
    else if (character === ')') parentheses -= 1;
    else if (character === '[') brackets += 1;
    else if (character === ']') brackets -= 1;
    else if (
      parentheses === 0 &&
      brackets === 0 &&
      (/[>+~]/.test(character) || /\s/.test(character))
    ) {
      start = index + 1;
    }
  }

  return selector.slice(start).trim();
}

function findClosingParenthesis(value, openingIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;

  for (let index = openingIndex; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '(') depth += 1;
    if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function subjectClasses(selectorText) {
  const classes = new Set();

  for (const selector of splitTopLevel(selectorText)) {
    collectCompoundClasses(finalCompound(selector), classes);
  }

  return classes;
}

function collectCompoundClasses(compound, classes) {
  let parentheses = 0;
  let brackets = 0;
  let quote = null;
  let escaped = false;

  for (let index = 0; index < compound.length; index += 1) {
    const character = compound[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[') {
      brackets += 1;
      continue;
    }
    if (character === ']') {
      brackets -= 1;
      continue;
    }
    if (brackets > 0) continue;

    if (parentheses === 0 && character === '.') {
      const match = compound.slice(index + 1).match(/^[A-Za-z_-][\w-]*/);
      if (match) {
        classes.add(match[0]);
        index += match[0].length;
      }
      continue;
    }

    if (parentheses === 0 && character === ':') {
      const functionalMatch = compound.slice(index).match(/^:(is|where)\(/);
      if (functionalMatch) {
        const openingIndex = index + functionalMatch[0].length - 1;
        const closingIndex = findClosingParenthesis(compound, openingIndex);
        assert.notEqual(
          closingIndex,
          -1,
          `unclosed :${functionalMatch[1]}() in ${compound}`,
        );
        const argumentsText = compound.slice(openingIndex + 1, closingIndex);
        for (const className of subjectClasses(argumentsText))
          classes.add(className);
        index = closingIndex;
        continue;
      }
    }

    if (character === '(') parentheses += 1;
    else if (character === ')') parentheses -= 1;
  }
}

function cssRule(source, selector) {
  const escapedSelector = selector
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  const match = source.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule for ${selector}`);
  return match[1];
}

test('selector parsing preserves functional selector groups', () => {
  assert.deepEqual(
    [
      ...subjectClasses(
        ':where(.profile-page, .export-page), .wrapper > :is(.labels-page, .zone-page)',
      ),
    ].sort(),
    ['export-page', 'labels-page', 'profile-page', 'zone-page'],
  );
  assert.deepEqual(
    [...subjectClasses('.profile-page h2, .wrapper > .overview-page')].sort(),
    ['overview-page'],
    'ancestor classes must not be mistaken for selector subjects',
  );
});

test('one shared outer page-width token defines the desktop frame', () => {
  assert.match(tokensSource, /--page-width:\s*1480px/);
  assert.doesNotMatch(tokensSource, /--content-max/);

  const definitions = allCss.match(/--page-width\s*:/g) ?? [];
  assert.equal(
    definitions.length,
    1,
    '--page-width must be defined exactly once',
  );
  assert.doesNotMatch(allCss, /--page-width-(?:wide|standard|narrow)/);
  assert.doesNotMatch(
    allCss,
    /1480px.*1480px/s,
    'the desktop frame must not be duplicated',
  );
});

test('the page title and the page content consume the same shared outer frame', () => {
  const sharedRule = cssRule(layoutSource, '.page-heading,\n.workspace-page');
  assert.match(sharedRule, /width:\s*min\(var\(--page-width\),\s*100%\)/);
  assert.match(sharedRule, /margin-inline:\s*auto/);

  const frameDeclarations =
    allCss.match(/width:\s*min\(var\(--page-width\),\s*100%\)/g) ?? [];
  assert.equal(
    frameDeclarations.length,
    1,
    'the frame must be declared once, for both selectors',
  );
  assert.doesNotMatch(allCss, /--page-frame-width/);
});

test('no route-dependent page width classification remains', () => {
  assert.doesNotMatch(
    appSource,
    /PageWidthCategory|PAGE_WIDTH_BY_TAB|getPageWidthCategory/,
  );
  assert.match(appSource, /<section className="workspace">/);
  assert.doesNotMatch(appSource, /page-width-/);
});

test('no page-width category shell class remains', () => {
  assert.doesNotMatch(allCss, /\.workspace\.page-width-/);
  assert.doesNotMatch(allCss, /page-width-(?:wide|standard|narrow)/);
});

test('the Labels local width hack remains absent', () => {
  assert.doesNotMatch(labelsCss, /\.workspace-page:has\(/);
  for (const { selector, declarations } of cssRules(labelsCss)) {
    if (subjectClasses(selector).has('labels-page')) {
      assert.doesNotMatch(declarations, OUTER_FRAME_OWNERSHIP);
    }
  }
});

test('the Emplacements whole-page cap remains absent', () => {
  assert.doesNotMatch(zonesSource, /max-width:\s*1120px/);
  assert.doesNotMatch(
    zonesSource,
    /:is\(\.zone-overview, \.zone-page\)|:where\(\.zone-overview, \.zone-page\)/,
  );

  const rule = cssRule(zonesSource, '.zone-page,\n.zone-overview');
  assert.doesNotMatch(
    rule,
    OUTER_FRAME_OWNERSHIP,
    'the Emplacements roots must not own the page frame',
  );
});

test('all actual page roots reject independent outer-frame ownership', () => {
  assert.deepEqual(
    [...PAGE_ROOT_SOURCE_BY_CLASS.keys()].sort(),
    [...PAGE_ROOT_CLASSES].sort(),
    'every configured page root must have a JSX source assertion',
  );
  for (const [className, source] of PAGE_ROOT_SOURCE_BY_CLASS) {
    assert.match(
      source,
      new RegExp(
        `className=(?:\\{[^}]*\\b${className}\\b[^}]*\\}|["'][^"']*\\b${className}\\b)`,
      ),
      `${className} must be a real JSX root`,
    );
  }

  const matchedRootClasses = new Set();
  let matchedRootRules = 0;

  for (const { file, source } of styleSheets) {
    for (const { selector, declarations } of cssRules(source)) {
      const matchedClasses = [...subjectClasses(selector)].filter((className) =>
        PAGE_ROOT_CLASSES.includes(className),
      );
      if (!matchedClasses.length) continue;

      matchedRootRules += 1;
      for (const className of matchedClasses) matchedRootClasses.add(className);
      assert.doesNotMatch(
        declarations,
        OUTER_FRAME_OWNERSHIP,
        `${file}: ${selector} is a page root and must not set width, max-width, margin, or margin-inline`,
      );
    }
  }

  assert.ok(matchedRootRules > 0, 'the page-root scan must inspect real rules');
  assert.ok(
    matchedRootClasses.size > 0,
    'the page-root scan must identify real root classes',
  );
});

test('all screen shell rules reject viewport-width workarounds', () => {
  const matchedShellClasses = new Set();
  let matchedShellRules = 0;

  for (const { file, source } of styleSheets) {
    if (file === 'src/styles/responsive/print.css') {
      assert.match(source.trim(), /^@media\s+print\s*\{[\s\S]*\}$/);
      continue;
    }

    for (const { selector, declarations } of cssRules(source)) {
      const matchedClasses = [...subjectClasses(selector)].filter((className) =>
        SHELL_CLASSES.includes(className),
      );
      if (!matchedClasses.length) continue;

      matchedShellRules += 1;
      for (const className of matchedClasses)
        matchedShellClasses.add(className);
      assert.doesNotMatch(
        declarations,
        /100vw/,
        `${file}: ${selector} must not use 100vw`,
      );
    }
  }

  assert.ok(
    matchedShellRules > 0,
    'the screen shell scan must inspect real rules',
  );
  assert.deepEqual(
    [...matchedShellClasses].sort(),
    [...SHELL_CLASSES].sort(),
    'the screen shell scan must cover every shell class',
  );
});

test('Profile uses Preferences and Security tabs without recent actions', () => {
  assert.match(profileViewSource, /<Tabs<ProfileTabId>/);
  assert.match(profileViewSource, /value: 'preferences'/);
  assert.match(profileViewSource, /value: 'security'/);
  assert.doesNotMatch(profileViewSource, /ProfileActionsSection/);
  assert.match(profileViewSource, /className=\{styles\.membershipsList\}/);
});

function containerBlock(source, name, minWideWidth) {
  const marker = `@container ${name} (width < ${minWideWidth}px)`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${marker}`);
  const opening = source.indexOf('{', start);
  let depth = 1;
  for (let index = opening + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(opening + 1, index);
  }
  assert.fail(`unclosed ${marker}`);
}

const boxDetailCss = componentStyleText('BoxPage');
const overviewCss = globalSelectorText(
  readSource('src/components/OverviewView.module.css'),
);
const overviewFilterCss = globalSelectorText(
  readSource('src/components/OverviewFilterBar.module.css'),
);
const filterBarCss = readSource('src/components/FilterBar.module.css');
const tabletCss = readSource('src/styles/responsive/tablet.css');
const phoneCss = readSource('src/styles/responsive/phone.css');

function containerQuery(source, name, condition) {
  const marker = `@container ${name} (${condition})`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${marker}`);
  const opening = source.indexOf('{', start);
  let depth = 1;
  for (let index = opening + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(opening + 1, index);
  }
  assert.fail(`unclosed ${marker}`);
}

test('the last reading card lays out by its own width and stacks on the phone', () => {
  const card = cssRule(boxDetailCss, '.last-reading-card');
  assert.match(card, /container:\s*last-reading\s*\/\s*inline-size/);
  // One white card: no tint, gradient or clipping behind its content, except
  // the recent comment state, which takes the box header's danger recipe.
  assert.match(card, /background:\s*var\(--color-surface\)/);
  assert.doesNotMatch(card, /overflow/);
  assert.doesNotMatch(boxDetailCss, /last-reading[^{]*::before/);
  const recent = cssRule(boxDetailCss, '.last-reading-card.is-recent-comment');
  assert.match(recent, /--last-reading-accent:\s*var\(--color-danger\)/);
  assert.match(recent, /border-color:\s*var\(--last-reading-accent\)/);
  assert.match(
    recent,
    /linear-gradient\(\s*90deg,\s*var\(--color-surface\) 66%,\s*color-mix\(in srgb, var\(--last-reading-accent\) 7%, var\(--color-surface\)\)\s*\)/,
  );
  assert.doesNotMatch(
    boxDetailCss
      .slice(
        boxDetailCss.indexOf('.last-reading-card'),
        boxDetailCss.indexOf('.measurement-form-section'),
      )
      .replace(recent, ''),
    /linear-gradient|--color-primary-soft/,
  );
  // Stacked by default: reading and action share the first row, every other
  // part spans the card, so a missing part leaves no empty row.
  const stacked = cssRule(boxDetailCss, '.last-reading-layout');
  assert.match(stacked, /grid-template-columns:\s*minmax\(0, 1fr\) auto/);
  assert.match(
    stacked,
    /grid-template-rows:\s*minmax\(var\(--control-height-base\), auto\)/,
  );
  assert.doesNotMatch(stacked, /grid-template-areas/);
  assert.match(
    cssRule(boxDetailCss, '.last-reading-layout > *'),
    /grid-column:\s*1 \/ -1/,
  );
  assert.match(
    cssRule(boxDetailCss, '.last-reading-layout > .last-reading-heading'),
    /grid-column:\s*1;\s*grid-row:\s*1/,
  );
  const action = cssRule(
    boxDetailCss,
    '.last-reading-layout > .measurement-summary-edit-button',
  );
  assert.match(action, /grid-column:\s*-2;\s*grid-row:\s*1/);
  assert.doesNotMatch(action, /position:\s*absolute/);
  // The comment follows a separator and keeps one line, two on the phone.
  const comment = cssRule(boxDetailCss, '.last-reading-comment');
  assert.match(comment, /--reading-comment-lines:\s*1/);
  assert.match(comment, /border-block-start:\s*1px solid var\(--color-line\)/);
  assert.match(comment, /box-sizing:\s*content-box/);
  assert.match(
    cssRule(
      boxDetailCss,
      '.last-reading-card[data-layout="phone"] .last-reading-comment',
    ),
    /--reading-comment-lines:\s*2/,
  );
  // Counts never clip: each pair stays whole and the pair of counts wraps.
  assert.match(
    cssRule(boxDetailCss, '.last-reading-count'),
    /white-space:\s*nowrap/,
  );
  assert.match(
    cssRule(boxDetailCss, '.last-reading-counts'),
    /flex-wrap:\s*wrap/,
  );
  // Beside the counts, off the phone: the comment wraps to a second row.
  const beside = containerQuery(boxDetailCss, 'last-reading', 'width >= 560px');
  assert.match(
    cssRule(
      beside,
      '.last-reading-card:not([data-layout="phone"]) .last-reading-layout',
    ),
    /grid-template-columns:\s*auto minmax\(0, 1fr\) auto/,
  );
  // One row on a wide tablet and a wide desktop card, with a vertical
  // separator before the comment.
  for (const [condition, selector] of [
    ['width >= 800px', '.last-reading-card:not([data-layout])'],
    ['width >= 900px', '.last-reading-card[data-layout="desktop"]'],
  ]) {
    const row = containerQuery(boxDetailCss, 'last-reading', condition);
    assert.match(
      cssRule(row, `${selector} .last-reading-layout`),
      /grid-template-columns:\s*auto auto minmax\(0, 1fr\) auto/,
    );
    const inline = cssRule(
      row,
      `${selector} .last-reading-layout > .last-reading-comment`,
    );
    assert.match(inline, /grid-row:\s*1;\s*grid-column:\s*3/);
    assert.match(
      inline,
      /border-inline-start:\s*1px solid var\(--color-line\)/,
    );
    assert.match(inline, /border-block-start:\s*0/);
  }
  for (const source of [tabletCss, phoneCss])
    assert.doesNotMatch(source, /last-reading/);
  // Desktop keeps the comment row's height without a comment while the
  // comment sits under the counts; on one row the reading sets the height.
  assert.match(
    containerQuery(
      boxDetailCss,
      'last-reading',
      'width >= 560px) and (width < 900px',
    ),
    /\.last-reading-card\[data-layout="desktop"\]\s*\.last-reading-layout\.is-without-comment::after \{[^}]*block-size:\s*calc\(/,
  );
  // The comment block has one fixed height, whatever the comment, from the
  // line count the page sets (two by default).
  const commentCss = readSource('src/components/ReadingComment.module.css');
  const root = cssRule(commentCss, '.root');
  assert.match(
    root,
    /--reading-comment-text:\s*calc\(\s*var\(--reading-comment-lines, 2\) \*\s*var\(--reading-comment-line\)/,
  );
  assert.match(root, /block-size:\s*calc\(\s*var\(--reading-comment-text\)/);
  assert.match(
    cssRule(commentCss, '.measure'),
    /block-size:\s*var\(--reading-comment-text\)/,
  );
  assert.doesNotMatch(commentCss, /\.mark|\.tooltip|data-tone/);
});

const boxHeaderCss = readBoxHeaderCss();

test('Box header adapts to its own width inside the box page container', () => {
  assert.match(
    cssRule(boxDetailCss, '.box-page'),
    /container:\s*box-detail\s*\/\s*inline-size/,
  );
  assert.match(
    cssRule(boxHeaderCss, '.header'),
    /container:\s*box-header\s*\/\s*inline-size/,
  );
  assert.match(boxHeaderCss, /^@layer components \{/m);
  // Desktop actions keep their natural width on one wrapping row.
  assert.match(cssRule(boxHeaderCss, '.actions'), /display:\s*flex/);
  assert.match(cssRule(boxHeaderCss, '.actions'), /flex-wrap:\s*wrap/);
  assert.doesNotMatch(boxHeaderCss, /display:\s*none/);
  // Header controls must keep their focus indicators outside their bounds.
  // Only the note text clips, for its two-line clamp; it holds no control.
  for (const rule of cssRules(boxHeaderCss))
    if (rule.selector !== '.noteText')
      assert.doesNotMatch(
        rule.declarations,
        /overflow:\s*hidden/,
        rule.selector,
      );

  const phoneMenu = cssRule(
    boxHeaderCss,
    '.header[data-layout="phone"] .tools :global(.row-action-menu-trigger)',
  );
  assert.match(resolveControlSizes(phoneMenu), /width:\s*44px/);
  assert.match(resolveControlSizes(phoneMenu), /height:\s*44px/);
  for (const css of [boxDetailCss, tabletCss, phoneCss])
    assert.doesNotMatch(
      css,
      /entity-header--box|box-zone-summary|box-header-tools|box-code-line/,
    );
  const imports = readSource('src/styles/index.css');
  assert.ok(
    imports.search(/['"]\.\/responsive\/tablet\.css['"]/) <
      imports.search(/['"]\.\/responsive\/phone\.css['"]/),
  );
  assert.match(imports, /responsive\/tablet\.css['"]\s+layer\(responsive\)/);
});

test('compact Box header wraps identity and facts instead of clipping them', () => {
  assert.match(cssRule(boxHeaderCss, '.code'), /white-space:\s*normal/);
  assert.match(cssRule(boxHeaderCss, '.code'), /overflow-wrap:\s*anywhere/);

  assert.match(cssRule(boxHeaderCss, '.field'), /overflow-wrap:\s*anywhere/);
  assert.match(cssRule(boxHeaderCss, '.field'), /min-width:\s*0/);
  assert.match(
    cssRule(boxHeaderCss, '.actions > button'),
    /overflow-wrap:\s*anywhere/,
  );
});

test('Overview filters stack before their tracks exceed the container', () => {
  assert.match(
    cssRule(overviewFilterCss, '.overview-filters'),
    /container:\s*overview-filters\s*\/\s*inline-size/,
  );
  // 730px of tracks + 24px gaps + 24px padding = 778px.
  const compact = containerBlock(overviewFilterCss, 'overview-filters', 778);
  assert.match(
    cssRule(compact, '.overview-filter-fields'),
    /grid-template-columns:\s*minmax\(0,\s*1fr\)/,
  );
  const trackRules = cssRules(overviewFilterCss).filter(
    ({ selector }) => selector === '.overview-filter-fields',
  );
  assert.equal(
    trackRules.length,
    2,
    'no viewport override may restore overflowing filter tracks',
  );
  assert.match(cssRule(filterBarCss, '.header'), /flex-wrap:\s*wrap/);
  assert.match(cssRule(filterBarCss, '.header > div'), /flex-wrap:\s*wrap/);
  assert.match(
    cssRule(overviewFilterCss, '.overview-sort-buttons button'),
    /overflow-wrap:\s*anywhere/,
  );
  assert.equal(
    (
      readSource('src/components/OverviewFilterBar.tsx').match(
        /className="overview-sort-buttons"/g,
      ) ?? []
    ).length,
    1,
  );
});

test('narrow Overview result headers keep identity and location controls in flow', () => {
  const resultRule = cssRules(overviewCss).find(
    ({ selector }) => selector === '.overview-box-summary',
  );
  assert.ok(resultRule);
  assert.match(
    resultRule.declarations,
    /container:\s*overview-result\s*\/\s*inline-size/,
  );

  assert.match(
    cssRule(overviewCss, '.overview-box-identity'),
    /min-width:\s*0/,
  );
  assert.match(
    cssRule(overviewCss, '.overview-zone-label'),
    /overflow-wrap:\s*anywhere/,
  );
  assert.match(
    cssRule(overviewCss, '.overview-zone-button'),
    /max-width:\s*100%/,
  );

  assert.match(
    cssRule(overviewCss, '.overview-box-summary > header'),
    /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+fit-content\(40%\)/,
  );
  assert.match(
    cssRule(overviewCss, '.overview-zone-button'),
    /overflow-wrap:\s*anywhere/,
  );

  assert.match(
    overviewViewSource,
    /className="overview-zone-button"[\s\S]*?onClick=\{\(\) => \{\s*const zone = entry\.box\.thermal_zone;\s*if \(zone\) onOpenZone\(zone\.id\);/,
  );
});

test('all Zone hero variants reserve only the identity track at every CSS layer', () => {
  for (const source of [zonesSource, tabletCss, phoneCss]) {
    const rules = cssRules(source).filter(({ selector }) =>
      /\.(?:zone-sheet-hero|zone-directory-hero)$/.test(selector),
    );
    assert.ok(rules.length > 0);
    for (const { selector, declarations } of rules) {
      assert.match(
        declarations,
        /--entity-columns:\s*minmax\(0,\s*1fr\)/,
        selector,
      );
      assert.match(declarations, /--entity-areas:\s*"identity"\s*;/, selector);
    }
  }
  for (const source of [
    zonesViewSource,
    readSource('src/components/ZoneMovementHistory.tsx'),
  ]) {
    const heroes = [
      ...source.matchAll(
        /<header className="entity-header entity-header--zone[^"\n]*">([\s\S]*?)<\/header>/g,
      ),
    ];
    assert.ok(heroes.length > 0);
    for (const [, hero] of heroes) {
      assert.match(hero, /entity-header__identity/);
      assert.doesNotMatch(
        hero,
        /entity-header__(?:summary|actions)|zone-hero-summary|zone-hero-actions/,
      );
    }
  }
});

test('home My actions summary pins a 2-line clamp and FilterBar keeps coarse-pointer Reset hit area out of flow', () => {
  const pilotageActionsCss = readSource(
    'src/components/PilotageActions.module.css',
  );
  assert.match(
    cssRule(pilotageActionsCss, '.summary'),
    /-webkit-line-clamp:\s*2/,
  );
  assert.match(cssRule(pilotageActionsCss, '.summary'), /line-clamp:\s*2/);

  const filterBarCss = readSource('src/components/FilterBar.module.css');
  assert.match(
    filterBarCss,
    /@media \(pointer: coarse\)[\s\S]*?\.header button::after\s*\{[\s\S]*?min-block-size:\s*var\(--control-height-base\)/,
  );
  assert.doesNotMatch(
    filterBarCss,
    /@media \(pointer: coarse\)[\s\S]*?\.header button\s*\{[^}]*min-block-size/,
  );

  const adminCss = globalSelectorText(
    readSource('src/components/JournalRow.module.css'),
  );
  assert.match(
    cssRule(adminCss, '.admin-audit-row.is-personal'),
    /grid-template-columns:\s*56px\s+minmax\(0,\s*1fr\)\s+auto/,
  );
  assert.doesNotMatch(
    cssRule(adminCss, '.admin-audit-row'),
    /min-height:\s*72px/,
  );
});
