// Value and selector rules for the CSS ownership ratchet: raw-color detection
// (hex, color functions, named colors, including inside color-mix()),
// var() fallback inspection, custom-property rules, and metric bucketing.
// Used by css-ownership.mjs; kept separate to stay under the line limit.

export const COLOR_PROPERTIES = new Set(
  `color background background-color background-image border border-top border-right border-bottom border-left border-color border-top-color border-right-color border-bottom-color border-left-color border-block border-block-start border-block-end border-block-color border-block-start-color border-block-end-color border-inline border-inline-start border-inline-end border-inline-color border-inline-start-color border-inline-end-color border-image border-image-source outline outline-color text-decoration text-decoration-color column-rule column-rule-color fill stroke caret-color accent-color`.split(
    ' ',
  ),
);
const NAMED_COLORS = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgrey darkgreen darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray grey green greenyellow honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgrey lightgreen lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(
    ' ',
  ),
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
const KEYWORDS = new Set(
  `inherit initial unset revert revert-layer auto`.split(' '),
);
const ZERO_PATTERN = /^0(\.0+)?[a-z%]*$/i;
// Type selectors that make a selector global even inside :is()/:where() lists.
const ELEMENT_NAMES = new Set(
  `a abbr address area article aside audio b base blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output picture pre progress q rp rt ruby s samp script section select slot small source span strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track u ul var video wbr`.split(
    ' ',
  ),
);
const TYPE_SELECTOR_PATTERN = /(^|[\s>+~,(:])(\*|[a-zA-Z][\w-]*)/g;
const FONT_SIZE_PROPERTIES = new Set(['font-size', 'font']);
const SHADOW_PROPERTIES = new Set(['box-shadow', 'text-shadow']);
const RADIUS_PROPERTY_PATTERN = /^border(-[a-z]+)?-radius$/;
const SPACING_PROPERTY_PATTERN =
  /^(margin|padding|gap|row-gap|column-gap|scroll-margin|scroll-padding)(-[a-z]+)?$/;
export const PALETTE_REFERENCE_PATTERN = /var\(\s*--palette-[\w-]+/i;
export const METRIC_BUCKETS = [
  'lines',
  'fontSizes',
  'colors',
  'radii',
  'shadows',
  'zIndexes',
  'spacings',
];

export function metricBucket(property) {
  if (FONT_SIZE_PROPERTIES.has(property)) return 'fontSizes';
  if (COLOR_PROPERTIES.has(property)) return 'colors';
  if (RADIUS_PROPERTY_PATTERN.test(property)) return 'radii';
  if (SHADOW_PROPERTIES.has(property)) return 'shadows';
  if (property === 'z-index') return 'zIndexes';
  if (SPACING_PROPERTY_PATTERN.test(property)) return 'spacings';
  return null;
}

export const normalize = (value) => value.replace(/\s+/g, ' ').trim();
export const keyOf = (violation) =>
  `${violation.file}\0${violation.property}\0${violation.value}`;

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

export function isGlobalSelector(selector) {
  if (/:root\b/i.test(selector)) return true;
  const bare = selector.replace(/"[^"]*"|'[^']*'/g, '');
  for (const match of bare.matchAll(TYPE_SELECTOR_PATTERN)) {
    const name = match[2];
    if (name === '*' || ELEMENT_NAMES.has(name.toLowerCase())) return true;
  }
  return false;
}

function topLevelCommaIndex(text) {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    else if (character === ',' && depth === 0) return index;
  }
  return -1;
}

// var() fallbacks are inspected with the same rules as plain values, so
// `var(--color-ink, #f00)` cannot smuggle a raw color past the color check.
function extractVarFallbacks(value) {
  const fallbacks = [];
  const pattern = /var\(/gi;
  let match = pattern.exec(value);
  while (match) {
    let depth = 1;
    let index = match.index + 4;
    while (index < value.length && depth > 0) {
      if (value[index] === '(') depth += 1;
      else if (value[index] === ')') depth -= 1;
      index += 1;
    }
    const inner = value.slice(match.index + 4, index - 1);
    const comma = topLevelCommaIndex(inner);
    if (comma !== -1) fallbacks.push(inner.slice(comma + 1).trim());
    match = pattern.exec(value);
  }
  return fallbacks;
}

const isVarOrKeyword = (value) =>
  /^var\(/i.test(value) || KEYWORDS.has(value.toLowerCase());
const isZeroVarOrKeyword = (value) =>
  ZERO_PATTERN.test(value) || isVarOrKeyword(value);
const isNoneVarOrKeyword = (value) =>
  /^none$/i.test(value) || isVarOrKeyword(value);
const isZeroAutoVarOrKeyword = (value) =>
  /^(0|auto)$/i.test(value) || isVarOrKeyword(value);
const fontSizeAllowed = (value, printContext) =>
  isVarOrKeyword(value) || (printContext && PRINT_UNIT_PATTERN.test(value));
const fontShorthandAllowed = (value, printContext) =>
  (printContext && PRINT_UNIT_PATTERN.test(value)) ||
  !SIZE_UNIT_PATTERN.test(stripReferences(value));
const radiusAllowed = (value) => splitTopLevel(value).every(isZeroVarOrKeyword);
const hasRawSize = (value) =>
  SIZE_UNIT_PATTERN.test(value) && !ZERO_PATTERN.test(value.trim());
const COMPONENT_LOCAL_NAME = /^--[a-z0-9]+(-[a-z0-9]+)+$/;

// Maps a custom property to the properties that reference it via var(--x)
// in the same file, so module-local properties can be checked by use.
export function collectVarUses(decls) {
  const uses = new Map();
  for (const decl of decls) {
    if (decl.prop.toLowerCase().startsWith('--')) continue;
    for (const match of decl.value.matchAll(/var\(\s*(--[\w-]+)/gi)) {
      const name = match[1].toLowerCase();
      let set = uses.get(name);
      if (!set) {
        set = new Set();
        uses.set(name, set);
      }
      set.add(decl.prop.toLowerCase());
    }
  }
  return uses;
}

// Token-only kinds: their values must always come from tokens, so a custom
// property used by one of them must itself hold a token reference.
export function tokenOnlyFamily(property) {
  if (COLOR_PROPERTIES.has(property)) return 'raw-color';
  if (property === 'font-size' || property === 'font') return 'font-size';
  if (RADIUS_PROPERTY_PATTERN.test(property)) return 'radius';
  if (SHADOW_PROPERTIES.has(property)) return 'shadow';
  if (property === 'z-index') return 'z-index';
  return null;
}

const isKeyword = (value) => KEYWORDS.has(value.toLowerCase());
const TOKEN_VALUE_ALLOWED = {
  radius: (value) =>
    /^var\(--radius-/i.test(value) ||
    ZERO_PATTERN.test(value) ||
    isKeyword(value),
  'raw-color': (value) =>
    /^var\(--color-/i.test(value) ||
    (/^color-mix\(/i.test(value) && !isRawColor(value)) ||
    isKeyword(value),
  'font-size': (value) => /^var\(--font-size-/i.test(value) || isKeyword(value),
  shadow: (value) =>
    /^var\(--shadow-/i.test(value) ||
    /^var\(--color-/i.test(value) ||
    /^none$/i.test(value) ||
    isKeyword(value),
  'z-index': (value) =>
    /^var\(--z/i.test(value) || /^(0|auto)$/i.test(value) || isKeyword(value),
};

function checkCategory(
  file,
  property,
  value,
  fallbacks,
  kind,
  allowed,
  printContext,
) {
  if (
    !allowed(value, printContext) ||
    fallbacks.some((fallback) => !allowed(fallback, printContext))
  ) {
    return { file, property, value, kind };
  }
  return null;
}

// Custom property definitions outside tokens.css: colors must reference
// semantic tokens (directly or through color-mix()); raw colors, shadows,
// font sizes and z-index are always flagged; raw size metrics are allowed
// only as --<component>-<role> inside a co-located CSS Module, and only for
// layout lengths (width, height, gap, padding, margin, inset uses) — a
// property used by a token-only kind must hold a token (checked by use).
function customPropertyViolation(
  file,
  property,
  value,
  fallbacks,
  printContext,
  varUses,
) {
  if (isRawColor(value) || fallbacks.some((fallback) => isRawColor(fallback))) {
    return { file, property, value, kind: 'raw-color' };
  }
  // By use: a custom property referenced by a token-only property (radius,
  // color, font size, shadow, z-index) must hold a token, never a raw value.
  const uses = varUses?.get(property);
  if (uses) {
    for (const usingProperty of uses) {
      const family = tokenOnlyFamily(usingProperty);
      if (!family) continue;
      const allowed = TOKEN_VALUE_ALLOWED[family];
      if (!allowed(value) || fallbacks.some((fallback) => !allowed(fallback))) {
        return { file, property, value, kind: family };
      }
    }
  }
  const segments = property.slice(2).split('-');
  if (property.includes('shadow')) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'shadow',
      isNoneVarOrKeyword,
      false,
    );
  }
  if (property.includes('font-size') || segments.includes('type')) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'font-size',
      fontSizeAllowed,
      printContext,
    );
  }
  if (segments.includes('z') || property.includes('z-index')) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'z-index',
      isZeroAutoVarOrKeyword,
      false,
    );
  }
  if (hasRawSize(value) || fallbacks.some(hasRawSize)) {
    const inCoLocatedModule = file.endsWith('.module.css');
    if (!(inCoLocatedModule && COMPONENT_LOCAL_NAME.test(property))) {
      return { file, property, value, kind: 'custom-size' };
    }
  }
  return null;
}

export function declarationViolation(file, decl, printContext, varUses) {
  const property = decl.prop.toLowerCase();
  const value = normalize(decl.value);
  if (printContext && PRINT_UNIT_PATTERN.test(value)) return null;
  const fallbacks = extractVarFallbacks(value);
  if (property.startsWith('--')) {
    return customPropertyViolation(
      file,
      property,
      value,
      fallbacks,
      printContext,
      varUses,
    );
  }
  if (COLOR_PROPERTIES.has(property)) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'raw-color',
      (candidate) => !isRawColor(candidate),
      false,
    );
  }
  if (property === 'font-size') {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'font-size',
      fontSizeAllowed,
      printContext,
    );
  }
  if (property === 'font') {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'font-size',
      fontShorthandAllowed,
      printContext,
    );
  }
  if (RADIUS_PROPERTY_PATTERN.test(property)) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'radius',
      radiusAllowed,
      false,
    );
  }
  if (SHADOW_PROPERTIES.has(property)) {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'shadow',
      isNoneVarOrKeyword,
      false,
    );
  }
  if (property === 'z-index') {
    return checkCategory(
      file,
      property,
      value,
      fallbacks,
      'z-index',
      isZeroAutoVarOrKeyword,
      false,
    );
  }
  return null;
}
