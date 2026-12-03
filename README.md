# @dmisdm/pandatail

Use your Tailwind v4 stylesheet as the **only** config for [Panda CSS](https://panda-css.com).

`@theme` becomes Panda tokens (still pointing at Tailwind's CSS variables, so both engines agree),
`@source` becomes Panda's `include`/`exclude`, and `@custom-variant` becomes Panda conditions.
No `panda.config.ts` required. You get Panda's typed `css()`, recipes and slot recipes alongside Tailwind utilities.

```css
/* src/app.css */
@import "tailwindcss";
@source "../ui";
@source not "../ui/legacy.tsx";
@custom-variant dark (&:where(.dark, .dark *));
@custom-variant hocus { &:hover, &:focus { @slot; } }
@theme { --color-brand-500: oklch(0.62 0.21 260); --radius-pill: 999px; }
```

```tsx
import { css } from "./styled-system/css";
css({ bg: "brand.500", rounded: "pill", _hocus: { p: 2 }, _dark: { bg: "blue.900" } });
```

## Requirements

Panda v2 (ESM, Node >= 22) and Tailwind v4.

```sh
npm i -D @dmisdm/pandatail @pandacss/dev @pandacss/compiler @pandacss/config \
  @pandacss/preset-base @pandacss/compiler-shared tailwindcss @tailwindcss/node
```

Keep `@tailwindcss/node` on the same version as `tailwindcss` and your Tailwind
build plugin (such as `@tailwindcss/vite`). Pandatail uses Tailwind's Node adapter to resolve CSS imports and
load plugins, then reads the resolved theme before Tailwind emits CSS.

## CLI

```sh
pandatail build   --css src/app.css            # codegen + stylesheet (default)
pandatail codegen --css src/app.css            # styled-system/ only
pandatail cssgen  --css src/app.css -o out.css # stylesheet only
pandatail watch   --css src/app.css            # rebuild on change
pandatail studio  --css src/app.css            # live Panda Studio (Panda >= 2.4)
```

| Option | Meaning |
| --- | --- |
| `-c, --css` | Tailwind entry stylesheet (required) |
| `-o, --out` | Output CSS file (default `<outdir>/styles.css`) |
| `--config` | Optional `panda.config.ts`, merged on top |
| `--outdir` | Codegen dir (default `styled-system`; keep the last segment `styled-system` or set `importMap` in your config) |
| `-i, --include` | Source glob, repeatable. Replaces the defaults |
| `--cwd` | Project root |

Import the generated `styled-system/styles.css` after Tailwind's CSS.

### Panda Studio

`pandatail studio --css src/app.css` opens [Panda Studio](https://panda-css.com/docs/theming/studio)
with your Tailwind-derived tokens and live usage of Panda styles. It uses Panda's local Studio server
and accepts `--cwd`, `--include`, `--outdir`, and optional `--config`. It doesn't create a project
`panda.config.ts` or write build artifacts. Use `--no-open` to print the link, or `--port 3001` to
choose a port (defaults to `6420`). The link is for local development, not a public URL.

Studio previews resolve simple aliases from `@theme` and unconditional `:root` declarations in local
stylesheets. They don't run your app's CSS cascade, so conditional overrides and unresolved CSS
variables may not render. Normal builds still reference Tailwind's variables.

## Vite plugin

Runs codegen and the stylesheet before your modules build, then watches CSS, config and source files during `vite dev`.

```ts
// vite.config.ts
import { pandatail } from "@dmisdm/pandatail/vite";

export default {
  plugins: [
    pandatail({
      css: "src/app.css",
      jsxStyleProps: "all", // <Box bg="brand.500" p="4" />
      jsxFramework: "react",
    }),
  ],
};
```

Options: everything `createPandatailProject` takes (`css`, `config`, `include`, `exclude`, `outdir`, `jsxFramework`,
`jsxStyleProps`, `preflight`, `importMap`, `prefix`, `hash`, `minify`), plus `outfile` and `verbose`. Explicit options win over a
`config` file. Import `styled-system/styles.css` after Tailwind's CSS. A change to the entry CSS or config reloads the project and the page.

## What maps, and what doesn't

| Tailwind                                                            | Panda                                                                         |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `@theme`                                                            | `theme.tokens` + `breakpoints`, as `var(--…)` references                      |
| `@source "x"` / `@source not "x"`                                   | `include` / `exclude`                                                         |
| `@custom-variant n (sel);`                                          | `conditions.extend.n`                                                         |
| `@custom-variant n { &:hover, &:focus { @slot } }`                  | same (single selector or at-rule wrapping one `@slot`)                        |
| `@plugin`                                                           | loaded for token extraction; plugin-defined utilities are not Panda utilities |
| `@source inline(...)`, complex `@custom-variant` blocks, `@utility` | warned about, not mapped                                                      |

Anything CSS can't express (text styles, recipes, patterns, utilities) goes in an optional
`panda.config.ts` passed with `--config`. It is merged after Tailwind's tokens, so it wins.

## Programmatic API

```ts
import { createPandatailProject, buildProject } from "@dmisdm/pandatail";

const project = await createPandatailProject({ css: "src/app.css", config: "panda.config.ts" });
const { cssPath, diagnostics } = buildProject(project);
// project.compiler is a Panda compiler; project.warnings lists unmapped CSS.
```

Prefer your own `panda.config.ts`? `tailwindPreset({ cssPath })` is async and returns a normal Panda preset
(use top-level `await` in the config).

## Limitations

- No PostCSS plugin yet; use the Vite plugin or the CLI (`watch` for dev).
- `@theme` changes need a rebuild; `watch` reloads the whole project when the CSS or config changes.
- Panda's cascade layers (`reset, base, tokens, recipes, utilities`) are separate from Tailwind's; check ordering if both emit a `utilities` layer.

## Changes in 0.4.0

Tailwind's Node adapter now resolves stylesheet imports and loads plugins and configs. This supports CSS-only package exports such as `tw-animate-css`. Add the `@tailwindcss/node` peer dependency at the same version as your Tailwind installation.

## Changes in 0.3.0

Breaking: sync API (`tailwindPresetSync`) and the demo site removed; Panda peers are `^2.0.0`.
Added: config-less compiler (`createPandatailProject`) and the `pandatail` CLI.
