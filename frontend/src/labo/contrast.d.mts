export type LaboTheme = 'labo-light' | 'labo-dark';
export const themes: readonly LaboTheme[];
export const surfaces: readonly string[];
export const statuses: readonly string[];
export function readPalette(css: string, theme: LaboTheme): Map<string, string>;
export function measurePairs(colors: ReadonlyMap<string, string>): {
  foreground: string;
  background: string;
  minimum: number;
  ratio: number;
}[];
