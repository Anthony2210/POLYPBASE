import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import {
  collectVarUses,
  declarationViolation,
  isGlobalSelector,
  keyOf,
  METRIC_BUCKETS,
  metricBucket,
  normalize,
  PALETTE_REFERENCE_PATTERN,
} from './css-value-rules.mjs';

// CSS ownership ratchet. Parses every first-party stylesheet under src/ with
// postcss; a committed allowlist (file + property + value, never line
// numbers) carries today's debt so only new violations fail. The value rules
// (raw colors, var() fallbacks, custom properties, metrics) live in
// css-value-rules.mjs.

export const LAYER_PROPERTY = '@layer';
export const GLOBAL_PROPERTY = '@global';
export const ALLOWLIST_VERSION = 1;

const TOKENS_FILE = 'src/styles/tokens.css';
const STYLES_INDEX = 'src/styles/index.css';

const CONDITIONAL_AT_RULES = new Set(
  `media supports container document scope starting-style`.split(' '),
);
const STATEMENT_AT_RULES = new Set(
  `keyframes -webkit-keyframes -moz-keyframes font-face page property counter-style viewport namespace`.split(
    ' ',
  ),
);
const SKIPPED_AT_RULES = new Set(['import', 'charset', 'layer']);

export function allowlistKeys(allowlist) {
  const keys = new Set();
  for (const [file, properties] of Object.entries(allowlist?.entries ?? {})) {
    for (const [property, values] of Object.entries(properties)) {
      for (const value of values) keys.add(`${file}\0${property}\0${value}`);
    }
  }
  return keys;
}

export function buildAllowlist(violations) {
  const entries = {};
  for (const violation of violations) {
    let file = entries[violation.file];
    if (!file) file = entries[violation.file] = {};
    let values = file[violation.property];
    if (!values) values = file[violation.property] = new Set();
    values.add(violation.value);
  }
  const sorted = {};
  for (const file of Object.keys(entries).sort()) {
    sorted[file] = {};
    for (const property of Object.keys(entries[file]).sort()) {
      sorted[file][property] = [...entries[file][property]].sort();
    }
  }
  return {
    version: ALLOWLIST_VERSION,
    note:
      'Legacy CSS debt keyed by file + property + value (never line numbers). ' +
      'Regenerate with `node scripts/check-css.mjs --update-allowlist` after ' +
      'moving styles to their owner; the check fails only on new violations.',
    entries: sorted,
  };
}

async function listCssFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return absolute.includes('node_modules') ? [] : listCssFiles(absolute);
      }
      return absolute.endsWith('.css') ? [absolute] : [];
    }),
  );
  return nested.flat();
}

function ancestorsOf(node) {
  const chain = [];
  let parent = node.parent;
  while (parent && parent.type !== 'root') {
    chain.unshift(parent);
    parent = parent.parent;
  }
  return chain;
}

function layerOf(node, fileLayer, declaredLayers) {
  const names = [];
  for (const ancestor of ancestorsOf(node)) {
    if (ancestor.type === 'atrule' && ancestor.name === 'layer') {
      names.push(...ancestor.params.split(',').map((part) => part.trim()));
    }
  }
  const declared = names.filter((name) => declaredLayers.has(name));
  if (names.length)
    return declared.length ? declared[declared.length - 1] : null;
  return fileLayer && declaredLayers.has(fileLayer) ? fileLayer : null;
}

function atRulePathOf(node) {
  const segments = [];
  for (const ancestor of ancestorsOf(node)) {
    if (ancestor.type === 'atrule' && ancestor.name !== 'layer') {
      segments.unshift(`@${ancestor.name} ${normalize(ancestor.params)}`);
    }
  }
  return segments;
}

function isPrintContext(node, fileLayer, declaredLayers) {
  if (layerOf(node, fileLayer, declaredLayers) === 'print') return true;
  return ancestorsOf(node).some(
    (ancestor) =>
      ancestor.type === 'atrule' &&
      (ancestor.name === 'page' ||
        (ancestor.name === 'media' && /(^|\s)print\b/i.test(ancestor.params))),
  );
}

async function readLayerContext(frontendRoot) {
  const indexPath = path.join(frontendRoot, STYLES_INDEX);
  const root = postcss.parse(await readFile(indexPath, 'utf8'), {
    from: indexPath,
  });
  const declaredLayers = new Set();
  const fileLayers = new Map();
  for (const node of root.nodes ?? []) {
    if (node.type !== 'atrule') continue;
    if (node.name === 'layer' && !node.nodes) {
      for (const name of node.params.split(',')) {
        declaredLayers.add(name.trim());
      }
    }
    if (node.name === 'import') {
      const match = node.params.match(
        /["']([^"']+\.css)["']\s*(?:layer\(([\w-]+)\))?/,
      );
      if (match) {
        const relative = path
          .normalize(path.join('src/styles', match[1]))
          .split(path.sep)
          .join('/');
        fileLayers.set(relative, match[2] ?? null);
      }
    }
  }
  return { declaredLayers, fileLayers };
}

function visitLayerRules(container, context, violations) {
  for (const node of container.nodes ?? []) {
    if (node.type === 'rule') {
      const inKeyframes = ancestorsOf(node).some(
        (ancestor) =>
          ancestor.type === 'atrule' && ancestor.name.endsWith('keyframes'),
      );
      if (inKeyframes) continue;
      const layer = layerOf(node, context.fileLayer, context.declaredLayers);
      if (!layer) {
        const global = isGlobalSelector(node.selector);
        violations.push({
          file: context.file,
          property: global ? GLOBAL_PROPERTY : LAYER_PROPERTY,
          value: [...atRulePathOf(node), normalize(node.selector)].join(' >> '),
          kind: global ? 'unlayered-global' : 'unlayered-rule',
        });
      }
      continue;
    }
    if (node.type !== 'atrule') continue;
    if (CONDITIONAL_AT_RULES.has(node.name) || node.name === 'layer') {
      visitLayerRules(node, context, violations);
      continue;
    }
    if (SKIPPED_AT_RULES.has(node.name)) continue;
    if (STATEMENT_AT_RULES.has(node.name)) {
      const layer = layerOf(node, context.fileLayer, context.declaredLayers);
      if (!layer) {
        violations.push({
          file: context.file,
          property: LAYER_PROPERTY,
          value: `@${node.name} ${normalize(node.params)}`,
          kind: 'unlayered-rule',
        });
      }
    }
  }
}

export async function analyzeCssOwnership({ frontendRoot, allowlistKeys }) {
  const { declaredLayers, fileLayers } = await readLayerContext(frontendRoot);
  const files = (await listCssFiles(path.join(frontendRoot, 'src'))).sort();
  const violations = [];
  const metricsPerFile = {};
  for (const absolute of files) {
    const file = path
      .relative(frontendRoot, absolute)
      .split(path.sep)
      .join('/');
    const source = await readFile(absolute, 'utf8');
    const root = postcss.parse(source, { from: absolute });
    const context = {
      file,
      fileLayer: fileLayers.get(file) ?? null,
      declaredLayers,
    };
    const fileMetrics = {
      lines: source.split(/\r?\n/).filter((line) => line.trim()).length,
      fontSizes: new Set(),
      colors: new Set(),
      radii: new Set(),
      shadows: new Set(),
      zIndexes: new Set(),
      spacings: new Set(),
    };
    metricsPerFile[file] = fileMetrics;
    visitLayerRules(root, context, violations);
    const decls = [];
    root.walkDecls((decl) => decls.push(decl));
    const varUses = collectVarUses(decls);
    for (const decl of decls) {
      const property = decl.prop.toLowerCase();
      const value = normalize(decl.value);
      const bucket = metricBucket(property);
      if (bucket && bucket !== 'lines') fileMetrics[bucket].add(value);
      // Palette primitives are theme-only: references and definitions are
      // allowed solely in the tokens layer, never in component or page CSS.
      const layer = layerOf(decl, context.fileLayer, declaredLayers);
      if (layer !== 'tokens') {
        if (property.startsWith('--palette-')) {
          violations.push({
            file,
            property,
            value,
            kind: 'palette-definition',
          });
        } else if (PALETTE_REFERENCE_PATTERN.test(decl.value)) {
          violations.push({
            file,
            property,
            value,
            kind: 'palette-reference',
          });
        }
      }
      if (file === TOKENS_FILE) continue;
      const printContext = isPrintContext(
        decl,
        context.fileLayer,
        declaredLayers,
      );
      const violation = declarationViolation(file, decl, printContext, varUses);
      if (violation) violations.push(violation);
    }
  }
  const metrics = {
    perFile: Object.fromEntries(
      Object.entries(metricsPerFile).map(([file, m]) => [
        file,
        {
          lines: m.lines,
          fontSizes: [...m.fontSizes].sort(),
          colors: [...m.colors].sort(),
          radii: [...m.radii].sort(),
          shadows: [...m.shadows].sort(),
          zIndexes: [...m.zIndexes].sort(),
          spacings: [...m.spacings].sort(),
        },
      ]),
    ),
    totals: null,
  };
  const totals = { files: files.length, lines: 0 };
  for (const bucket of METRIC_BUCKETS.slice(1)) {
    const union = new Set();
    for (const m of Object.values(metricsPerFile)) {
      for (const value of m[bucket]) union.add(value);
    }
    totals[bucket] = union.size;
  }
  for (const m of Object.values(metricsPerFile)) totals.lines += m.lines;
  metrics.totals = totals;
  const fresh = [];
  const legacy = [];
  const matched = new Set();
  const seenLegacy = new Set();
  for (const violation of violations) {
    const key = keyOf(violation);
    if (allowlistKeys?.has(key)) {
      matched.add(key);
      if (!seenLegacy.has(key)) {
        seenLegacy.add(key);
        legacy.push(violation);
      }
    } else {
      fresh.push(violation);
    }
  }
  const stale = [...(allowlistKeys ?? [])].filter((key) => !matched.has(key));
  return {
    files: files.map((absolute) =>
      path.relative(frontendRoot, absolute).split(path.sep).join('/'),
    ),
    metrics,
    violations: fresh,
    legacy,
    stale,
  };
}

const HINTS = {
  'unlayered-rule':
    'wrap the rule in an existing @layer or move it to the owning layered module',
  'unlayered-global':
    'global selectors belong to base/layout/print layers, never co-located CSS',
  'raw-color': 'use an app token from tokens.css, e.g. var(--color-…)',
  'font-size': 'use var(--font-size-…) from tokens.css',
  radius: 'use var(--radius-…) from tokens.css',
  shadow: 'use var(--shadow-…) from tokens.css',
  'z-index': 'add a stacking token in tokens.css and use var(--…)',
  'palette-reference':
    'components use semantic roles (var(--color-…)); --palette-* is theme-only (tokens layer)',
  'palette-definition':
    'palette primitives are defined only in the tokens layer (the theme)',
  'custom-size':
    'raw size in a custom property is allowed only as --<component>-<role> in a co-located *.module.css; otherwise use a token from tokens.css',
};

export function formatViolation(violation) {
  return `${violation.file}: ${violation.kind} in ${violation.property} (${JSON.stringify(violation.value)}) — ${HINTS[violation.kind]}`;
}

export function legacyCountsPerFile(legacy) {
  const counts = new Map();
  for (const violation of legacy) {
    counts.set(violation.file, (counts.get(violation.file) ?? 0) + 1);
  }
  return [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
}
