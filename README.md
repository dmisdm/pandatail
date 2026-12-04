# @dmisdm/pandatail

Use your Tailwind v4 stylesheet as the **only** config for [Panda CSS](https://panda-css.com).

`@theme` becomes Panda tokens (still pointing at Tailwind's CSS variables, so both engines agree),
`@source` becomes Panda's `include`/`exclude`, and `@custom-variant` becomes Panda conditions.
No `panda.config.ts` required. Use Panda's typed `css()` alongside Tailwind utilities, and try the experimental
[`@panda` directive](#experimental-panda-css-config) for styles and recipes.

```css
/* src/app.css */
@import "tailwindcss";
@source "../ui";
@source not "../ui/legacy.tsx";
@custom-variant dark (&:where(.dark, .dark *));
@custom-variant hocus {
  &:hover,
  &:focus {
    @slot;
  }
}
@theme {
  --color-brand-500: oklch(0.62 0.21 260);
  --radius-pill: 999px;
}
```

```tsx
import { css } from "./styled-system/css";
css({
  bg: "brand.500",
  rounded: "pill",
  _hocus: { p: 2 },
  _dark: { bg: "blue.900" },
});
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
pandatail check   --css src/app.css            # diagnostics without codegen or CSS output
```

| Option          | Meaning                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| `-c, --css`     | Tailwind entry stylesheet (takes precedence over `--shadcn`)                                                   |
| `--shadcn`      | Read the entry stylesheet from `components.json` → `tailwind.css`                                              |
| `-o, --out`     | Output CSS file (default `<outdir>/styles.css`)                                                                |
| `--config`      | Optional `panda.config.ts`, merged on top                                                                      |
| `--outdir`      | Codegen dir (default `styled-system`; keep the last segment `styled-system` or set `importMap` in your config) |
| `-i, --include` | Source glob, repeatable. Replaces the defaults                                                                 |
| `--cwd`         | Project root                                                                                                   |

Import the generated `styled-system/styles.css` after Tailwind's CSS.

For shadcn projects, use `--shadcn` in place of `--css` with any project command:

```sh
pandatail build --shadcn
pandatail studio --shadcn --cwd packages/ui
```

At startup, Pandatail reads `components.json` from `--cwd` (or the current directory) and resolves
`tailwind.css` relative to that directory. In a monorepo, point `--cwd` at the workspace that owns
the config. An explicit `--css` skips config discovery.

### Panda Studio

`pandatail studio --css src/app.css` opens [Panda Studio](https://panda-css.com/docs/theming/studio)
with your Tailwind-derived tokens and live usage of Panda styles. It uses Panda's local Studio server
and accepts `--cwd`, `--include`, `--outdir`, and optional `--config`. It doesn't create a project
`panda.config.ts` or write build artifacts. Use `--no-open` to print the link, or `--port 3001` to
choose a port (defaults to `6420`). The link is for local development, not a public URL.

Studio previews resolve simple aliases from `@theme` and unconditional `:root` declarations in local
stylesheets. They don't run your app's CSS cascade, so conditional overrides and unresolved CSS
variables may not render. Normal builds still reference Tailwind's variables.

## Experimental `@panda` CSS config

Keep colors, shadows, and other individual tokens in Tailwind's `@theme`. Use `@panda` for named
compositions and component recipes. For example, a surface that combines color, border, radius,
and elevation is a Panda **layer style**, not a new token type.

```css
/* app.css */
@import "tailwindcss";
@reference "./design.panda.css";

@theme static {
  --color-panel: #f4f4f5;
  --color-panel-foreground: #18181b;
  --radius-panel: 0.75rem;
  --shadow-raised: 0 2px 6px #0002;
  --text-title: 1.5rem;
  --text-title--line-height: 1.25;
}
```

```css
/* design.panda.css */
@panda text-style title {
  font-size: title;
  line-height: var(--text-title--line-height);
  font-weight: 600;
}

@panda layer-style surface.raised {
  @description "Elevated panel";
  background-color: panel;
  color: panel-foreground;
  border: 1px solid;
  border-radius: panel;
  box-shadow: raised;
  &:hover {
    box-shadow: none;
  }
}

@panda recipe card {
  layer-style: surface.raised;
  text-style: title;
  @option density regular {
    padding: 1rem;
  }
  @option density compact {
    padding: 0.75rem;
  }
  @defaults {
    density: regular;
  }
}
```

`css({ textStyle: "title", layerStyle: "surface.raised" })` and `card({ density: "compact" })`
use the generated, typed Panda APIs. Style blocks accept CSS declarations, nested selectors and
CSS queries such as `@media`. Values can be Panda token names (like `panel`) or CSS values.
The other composition directive is `@panda animation-style`; use dotted names to group styles
and `.DEFAULT` for a group's base style.

Prefer a relative `@reference` for these definitions: Pandatail reads it, but Tailwind doesn't
emit its rules. Inline `@panda` blocks also work in Pandatail, but Tailwind's optimizer can warn
about and retain unknown block at-rules. `@theme static` ensures Tailwind outputs variables used
only by Panda. Tailwind's `@apply` and `@variant` inside Panda style blocks aren't supported.

For options without CSS shorthand, add `@panda config "./panda.json";` in either stylesheet.
This accepts plain Panda config data, such as semantic tokens, slot recipes, compound variants,
`staticCss`, and `strictTokens`. Pandatail locates the JSON relative to the declaring stylesheet;
settings such as `include` and `outdir` are still relative to the project root. Precedence is:
Panda presets → Tailwind and `@panda` styles → JSON → explicit `--config` → explicit options.
Use a JS/TS config for JavaScript-backed transforms.

Studio receives these entries through Panda's live design-system spec. Surface names and descriptions
are reported as layer styles; the hosted Studio controls their presentation. This doesn't add a custom
Surfaces tab or preview renderer. To try the included fixture from this repo:

```sh
bun run build
node dist/cli.js studio --cwd test/fixtures/css-config --css app.css
```

## Editor support and checking

`pandatail check` uses the same CSS parser as build and Studio, and checks the resolved project:

```sh
pandatail check --css src/app.css
pandatail check --shadcn --cwd packages/ui --warnings-as-errors
pandatail check --css src/app.css --json
```

It reports malformed blocks, unsupported nesting, invalid recipe defaults, and duplicate options
with file and line/column ranges. It then checks named composition references (`layer-style`,
`text-style`, `animation-style`), explicit `token(path)` references against the merged theme, and
Panda's diagnostics for the scanned source files. It doesn't guess whether arbitrary CSS values,
`var()` calls or `token(path, fallback)` are mistakes. Use the CSS language server for ordinary CSS linting.
It writes no Panda artifacts, exits nonzero on errors (and on warnings with `--warnings-as-errors`),
and `--json` returns `{ files, diagnostics }` for CI or other tools. The full check loads the project's
Tailwind/Panda config and plugins just like build, so run it in trusted projects.

### Zed + Tailwind IntelliSense

The **Pandatail companion** provides top-level `@panda` and kind completions, hover docs, and live
syntax diagnostics on unsaved buffers. It doesn't replace CSS or Tailwind IntelliSense and it doesn't
load imports, plugins, or project config. Use `check` for cross-file/theme-aware validation.

From a checkout, run `bun run build`, then use `zed: install dev extension` and select `editors/zed/`.
Building the dev extension requires Zed's Rust Wasm target (`wasm32-wasip2`). Add the companion to your
existing `languages.CSS.language_servers` list. For example, with Tailwind CSS mode:

```json
{
  "languages": {
    "CSS": {
      "language_servers": [
        "tailwindcss-intellisense-css",
        "pandatail-language-server",
        "!vscode-css-language-server"
      ]
    }
  },
  "lsp": {
    "pandatail-language-server": {
      "binary": {
        "path": "node",
        "arguments": [
          "/absolute/path/to/pandatail/dist/cli.js",
          "lsp",
          "--stdio"
        ]
      }
    }
  }
}
```

If `pandatail` is already on Zed's PATH, omit the `binary` override. If Zed can't find `node`, use its
absolute path. The adapter is opt-in and does not install the CLI or alter editor settings.

### CSS custom data

VS Code and other clients that forward [CSS custom data](https://github.com/microsoft/vscode-css-languageservice/blob/main/docs/customData.md)
can teach their usual CSS service the directive and property names without turning off unknown-at-rule
linting. For VS Code, point `css.customData` at the bundled file in workspace settings:

```json
{
  "css.customData": [
    "node_modules/@dmisdm/pandatail/editors/pandatail.css-data.json"
  ]
}
```

Custom data alone documents names; it cannot parse `@panda recipe …` or check that `@defaults` values
are declared. In Zed, use the companion rather than adding this setting to Tailwind's language server.
The companion does not filter diagnostics from other active servers.

## Vite plugin

Runs the same project checks as `pandatail check` automatically, before codegen and CSS output.
Errors fail `vite build`; warnings are logged without blocking it. In `vite dev`, errors go to the
Vite overlay and Pandatail keeps the last good output. The dev server keeps watching and rebuilds
when you fix the file. No separate checker process is needed.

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

Panda-specific definitions can go in `@panda`, its referenced JSON config, or an optional
`panda.config.ts` passed with `--config`.

## Programmatic API

```ts
import { createPandatailProject, buildProject } from "@dmisdm/pandatail";

const project = await createPandatailProject({
  css: "src/app.css",
  config: "panda.config.ts",
});
const { cssPath, diagnostics } = buildProject(project);
// project.compiler is a Panda compiler; project.warnings lists unmapped CSS.
```

Prefer your own `panda.config.ts`? `tailwindPreset({ cssPath })` is async and returns a normal Panda preset
(use top-level `await` in the config). It includes the `@panda` style and recipe definitions; only
Pandatail's project loader uses the project-level `@panda config` JSON.

## Limitations

- No PostCSS plugin yet; use the Vite plugin or the CLI (`watch` for dev).
- `@theme` changes need a rebuild; `watch` reloads the whole project when the CSS or config changes.
- Panda's cascade layers (`reset, base, tokens, recipes, utilities`) are separate from Tailwind's; check ordering if both emit a `utilities` layer.

## Changes in 0.6.0

- `--shadcn` discovers the Tailwind entry stylesheet from `components.json`.
- Experimental `@panda` CSS supports recipes, text/layer/animation styles, and a JSON config reference.
- `pandatail check` validates the DSL and project references. Vite runs the checks automatically and reports errors through its dev overlay.
- The companion language server adds `@panda` completion, hover help, and live syntax diagnostics.

## Changes in 0.4.0

Tailwind's Node adapter now resolves stylesheet imports and loads plugins and configs. This supports CSS-only package exports such as `tw-animate-css`. Add the `@tailwindcss/node` peer dependency at the same version as your Tailwind installation.

## Changes in 0.3.0

Breaking: sync API (`tailwindPresetSync`) and the demo site removed; Panda peers are `^2.0.0`.
Added: config-less compiler (`createPandatailProject`) and the `pandatail` CLI.
