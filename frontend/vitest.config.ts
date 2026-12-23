import { defineConfig, mergeConfig } from 'vitest/config';

import viteConfig from './vite.config.ts';

// Reuse the application Vite config (React plugin, define) so tests compile
// components exactly as the build does. This Vite version cannot merge
// callback configs, so resolve the function form first with command 'serve',
// like the dev server would.
const baseConfig =
  typeof viteConfig === 'function'
    ? viteConfig({ command: 'serve', mode: 'test' })
    : viteConfig;

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      // The chart tests apply the chart module stylesheet to assert computed SVG styles.
      css: { include: [/BiologicalTrendChart\.module\.css$/] },
      globals: false,
      include: ['src/**/*.test.{ts,tsx}'],
      setupFiles: ['src/test/setup.ts'],
    },
  }),
);
