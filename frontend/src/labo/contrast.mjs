export const themes = ['labo-light', 'labo-dark'];
export const surfaces = ['surface-canvas', 'surface-panel', 'surface-overlay'];
export const statuses = [
  'alive',
  'dead',
  'warning',
  'neutral',
  'temperature',
  'ephyrae',
  'info',
];

// Supported pairings are the contract; do not infer permission from a swatch.
const onSurfaces = (roles, minimum) =>
  roles.flatMap((foreground) =>
    surfaces.map((background) => ({ foreground, background, minimum })),
  );
const pairs = [
  ...onSurfaces(['text', 'text-secondary', 'accent', ...statuses], 4.5),
  ...onSurfaces(['divider', 'control-border', 'focus'], 3),
  { foreground: 'on-accent', background: 'accent', minimum: 4.5 },
  ...statuses.map((foreground) => ({
    foreground,
    background: `${foreground}-surface`,
    minimum: 4.5,
  })),
];

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function readPalette(css, theme) {
  const blocks = [...css.matchAll(/\[data-theme="([^"]+)"\]\s*\{([^{}]*)\}/g)];
  const matching = blocks.filter(([, name]) => name === theme);
  if (matching.length !== 1)
    throw new Error(`Expected one palette for ${theme}`);
  const colors = new Map();
  const expected = new Set(
    pairs.flatMap(({ foreground, background }) => [foreground, background]),
  );
  for (const [, role, value] of matching[0][2].matchAll(
    /--ln-([\w-]+):\s*([^;]+);/g,
  )) {
    if (role === 'elevation-overlay') continue;
    if (
      colors.has(role) ||
      !expected.delete(role) ||
      !/^#[\da-f]{6}$/i.test(value.trim())
    ) {
      throw new Error(
        `${theme}: duplicate, unpaired, or non-opaque color role ${role}`,
      );
    }
    colors.set(role, value.trim());
  }
  if (expected.size)
    throw new Error(`${theme}: missing ${[...expected].join(', ')}`);
  return colors;
}

export function measurePairs(colors) {
  return pairs.map((pair) => {
    const a = luminance(colors.get(pair.foreground));
    const b = luminance(colors.get(pair.background));
    return {
      ...pair,
      ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
    };
  });
}
