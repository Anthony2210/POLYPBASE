import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';

// CSS ownership ratchet. Parses every first-party stylesheet under src/ with
// the postcss copy already installed through vite (package-lock.json), flags
// rules and values that break the ownership rules, and lets a committed
// allowlist (file + property + value, never line numbers) carry today's debt
// so only new violations fail.

export const LAYER_PROPERTY = '@layer';
export const GLOBAL_PROPERTY = '@global';
export const ALLOWLIST_VERSION = 1;

const TOKENS_FILE = 'src/styles/tokens.css';
const STYLES_INDEX = 'src/styles/index.css';

const CONDITIONAL_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'document',
  'scope',
  'starting-style',
]);
const STATEMENT_AT_RULES = new Set([
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
  'font-face',
  'page',
  'property',
  'counter-style',
  'viewport',
  'namespace',
]);
const SKIPPED_AT_RULES = new Set(['import', 'charset', 'layer']);

const COLOR_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline',
  'outline-color',
  'text-decoration',
  'text-decoration-color',
  'column-rule',
  'column-rule-color',
  'fill',
  'stroke',
  'caret-color',
  'accent-color',
]);
const NAMED_COLORS = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black ' +
    'blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse ' +
    'chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan ' +
    'darkgoldenrod darkgray darkgrey darkgreen darkkhaki darkmagenta ' +
    'darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite ' +
    'forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray grey green ' +
    'greenyellow honeydew hotpink indianred indigo ivory khaki lavender ' +
    'lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgrey lightgreen lightpink lightsalmon ' +
    'lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue ' +
    'lightyellow lime limegreen linen magenta maroon mediumaquamarine ' +
    'mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue ' +
    'mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream ' +
    'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange ' +
    'orangered orchid palegoldenrod palegreen paleturquoise palevioletred ' +
    'papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red ' +
    'rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell ' +
    'sienna silver skyblue slateblue slategray slategrey snow springgreen ' +
    'steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke ' +
    'yellow yellowgreen'
  ).split(' '),
);
const NAMED_COLOR_PATTERN = new RegExp(
  `(^|[^\\w-])(${[...NAMED_COLORS].join('|')})([^\\w-]|$)`,
  'i',
);
const HEX_PATTERN = /#[0-9a-f]{3,8}\b/i;
const COLOR_FUNCTION_PATTERN =
  /\b(?:rgb|rgba|hsl|hsla|lab|lch|oklab|oklch|hwb|color)\(/i;
const PRINT_UNIT_PATTERN = /^\d*\.?\d+(mm|cm|in|pt|pc|q)$/i;
const SIZE_UNIT_PATTERN =
  /\d*\.?\d+(px|rem|em|%|pt|pc|in|cm|mm|q|ex|ch|lh|vh|vw|dvh|svh)\b/i;
const KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'auto',
]);
const ZERO_PATTERN = /^0(\.0+)?[a-z%]*$/i;
// Type selectors that make a selector global even inside :is()/:where() lists.
const ELEMENT_NAMES = new Set(
  (
    'a abbr address area article aside audio b base blockquote body br button ' +
    'canvas caption cite code col colgroup data datalist dd del details dfn ' +
    'dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 ' +
    'h3 h4 h5 h6 head header hr html i iframe img input ins kbd label legend ' +
    'li link main map mark menu meta meter nav noscript object ol optgroup ' +
    'option output picture pre progress q rp rt ruby s samp script section ' +
    'select slot small source span strong style sub summary sup svg table ' +
    'tbody td template textarea tfoot th thead time title tr track u ul var ' +
    'video wbr'
  ).split(' '),
);
const TYPE_SELECTOR_PATTERN = /(^|[\s>+~,(:])(\*|[a-zA-Z][\w-]*)/g;
const FONT_SIZE_PROPERTIES = new Set(['font-size', 'font']);
const SHADOW_PROPERTIES = new Set(['box-shadow', 'text-shadow']);
const RADIUS_PROPERTY_PATTERN = /^border(-[a-z]+)?-radius$/;
const SPACING_PROPERTY_PATTERN =
  /^(margin|padding|gap|row-gap|column-gap|scroll-margin|scroll-padding)(-[a-z]+)?$/;
const PALETTE_REFERENCE_PATTERN = /var\(\s*--palette-[\w-]+/i;
export const METRIC_BUCKETS = [
  'lines',
  'fontSizes',
  'colors',
  'radii',
  'shadows',
  'zIndexes',
  'spacings',
];

function metricBucket(property) {
  if (FONT_SIZE_PROPERTIES.has(property)) return 'fontSizes';
  if (COLOR_PROPERTIES.has(property)) return 'colors';
  if (RADIUS_PROPERTY_PATTERN.test(property)) return 'radii';
  if (SHADOW_PROPERTIES.has(property)) return 'shadows';
  if (property === 'z-index') return 'zIndexes';
  if (SPACING_PROPERTY_PATTERN.test(property)) return 'spacings';
  return null;
}

const normalize = (value) => value.replace(/\s+/g, ' ').trim();
const keyOf = (violation) =>
  `${violation.file}\0${violation.property}\0${violation.value}`;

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

function splitTopLevel(value) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const character of value) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (depth === 0 && /\s/.test(character)) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function stripReferences(value) {
  let result = value;
  let previous;
  do {
    previous = result;
    result = result.replace(/var\([^()]*\)/gi, ' ');
  } while (result !== previous);
  return result.replace(/url\([^)]*\)/gi, ' ').replace(/"[^"]*"|'[^']*'/g, ' ');
}

function isRawColor(value) {
  const bare = stripReferences(value);
  return (
    HEX_PATTERN.test(bare) ||
    COLOR_FUNCTION_PATTERN.test(bare) ||
    NAMED_COLOR_PATTERN.test(bare)
  );
}

function isGlobalSelector(selector) {
  if (/:root\b/i.test(selector)) return true;
  const bare = selector.replace(/"[^"]*"|'[^']*'/g, '');
  for (const match of bare.matchAll(TYPE_SELECTOR_PATTERN)) {
    const name = match[2];
    if (name === '*' || ELEMENT_NAMES.has(name.toLowerCase())) return true;
  }
  return false;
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

function declarationViolation(file, decl, printContext) {
  const property = decl.prop.toLowerCase();
  const value = normalize(decl.value);
  if (printContext && PRINT_UNIT_PATTERN.test(value)) return null;
  const keyword = KEYWORDS.has(value.toLowerCase());
  if (property.startsWith('--')) {
    return isRawColor(value)
      ? { file, property, value, kind: 'raw-color' }
      : null;
  }
  if (COLOR_PROPERTIES.has(property) && isRawColor(value)) {
    return { file, property, value, kind: 'raw-color' };
  }
  if (property === 'font-size') {
    if (!/^var\(/i.test(value) && !keyword) {
      return { file, property, value, kind: 'font-size' };
    }
    return null;
  }
  if (property === 'font') {
    const bare = stripReferences(value);
    if (SIZE_UNIT_PATTERN.test(bare)) {
      return { file, property, value, kind: 'font-size' };
    }
    return null;
  }
  if (/^border(-[a-z]+)?-radius$/.test(property)) {
    const allowed = splitTopLevel(value).every(
      (part) =>
        ZERO_PATTERN.test(part) ||
        /^var\(/i.test(part) ||
        KEYWORDS.has(part.toLowerCase()),
    );
    return allowed ? null : { file, property, value, kind: 'radius' };
  }
  if (property === 'box-shadow' || property === 'text-shadow') {
    if (!/^none$/i.test(value) && !/^var\(/i.test(value) && !keyword) {
      return { file, property, value, kind: 'shadow' };
    }
    return null;
  }
  if (property === 'z-index') {
    if (!/^(0|auto)$/i.test(value) && !/^var\(/i.test(value) && !keyword) {
      return { file, property, value, kind: 'z-index' };
    }
    return null;
  }
  return null;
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
        const rulePath = [...atRulePathOf(node), normalize(node.selector)].join(
          ' >> ',
        );
        violations.push({
          file: context.file,
          property: isGlobalSelector(node.selector)
            ? GLOBAL_PROPERTY
            : LAYER_PROPERTY,
          value: rulePath,
          kind: isGlobalSelector(node.selector)
            ? 'unlayered-global'
            : 'unlayered-rule',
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
    root.walkDecls((decl) => {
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
      if (file === TOKENS_FILE) return;
      const printContext = isPrintContext(
        decl,
        context.fileLayer,
        declaredLayers,
      );
      const violation = declarationViolation(file, decl, printContext);
      if (violation) violations.push(violation);
    });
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
