# Frontend styles

One-screen CSS ownership lookup. The [frontend reference](../../../docs/reference/frontend.md#css-ownership)
describes the rules in full.

[`index.css`](index.css) is the entry point and declares the layer order, which is
the cascade contract: `tokens`, `base`, `layout`, `components`, `pages`,
`responsive`, `print`.

| Owner | Where | Holds |
| --- | --- | --- |
| Component module | co-located `*.module.css`, `@layer components` | the component's styles and device variants; exposes `--<component>-<role>` custom properties |
| Page | `pages/<page>.css`, `@layer pages` | that page's own layout and composition; uses component props, not component internals |
| Global | [`tokens.css`](tokens.css), `base.css`, `layout.css`, `components/`, `responsive/`, `print` | app tokens, base, shell, shared primitives, device variants, print |

Where to change spacing: the scale (`--space-*`) lives in
[`tokens.css`](tokens.css); a page's spacing in its `pages/<page>.css`; a
component's padding or gap in its module; shell/primitive device spacing in
`responsive/phone.css` / `tablet.css`, a component's device spacing in its
module's `@layer responsive` block; print spacing in `responsive/print.css`.

Rules of thumb: use semantic tokens only (`var(--color-…)`), never
`--palette-*` primitives or raw values — see
[token levels and themes](../../../docs/reference/frontend.md#token-levels-and-themes);
never raw colors, literal font sizes, non-zero radii, shadows or literal
`z-index` outside `tokens.css`; state classes are `is-*`, print slots opt in
with `print-keep`; no `!important` for ordinary overrides; keep every rule in
an existing layer.

From `frontend/`, run `npm run check:css` after a change: it reports the
committed legacy allowlist (`../../scripts/css-ownership-allowlist.json`) per
file and fails only on new violations. For visual validation, follow the
[development and QA guide](../../../docs/operations/development-qa.md).
