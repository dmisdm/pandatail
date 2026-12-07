# `@panda` CSS reference

Pandatail reads these directives from your Tailwind v4 entry stylesheet and the stylesheets it imports or references. Keep single design tokens (colors, radii, shadows, etc.) in Tailwind's `@theme`. Use `@panda` to combine them into reusable styles and recipes.

## `@panda`

```css
@panda <kind> <name> { … }
```

Place `@panda` at the top level. Choose `text-style` for typography, `layer-style` for visual compositions, `animation-style` for motion styles, or `recipe` for component styles with variants. `@panda config "./panda.json";` is the only statement form.

Blocks accept CSS declarations, Tailwind `@apply`, and nested selectors or queries. Add `@description "…";` directly inside a block for metadata. `@option`, `@compound`, `@defaults`, and `@slot` belong inside a recipe (`@slot` also inside `@option` and `@compound`).

## `text-style`

```css
@panda text-style <name> { … }
```

Define reusable typography. Use it as `css({ textStyle: "heading.lg" })` in code or `text-style: heading.lg;` in another Panda block.

```css
@panda text-style heading.lg {
  @description "Large section heading";
  font-size: 1.5rem;
  line-height: 1.25;
  font-weight: 600;
}
```

Dotted names group styles. Use `heading.DEFAULT` for the base style exposed as `heading`.

## `layer-style`

```css
@panda layer-style <name> { … }
```

Package visual styles such as a surface, border, or elevation. Use it as `css({ layerStyle: "surface.raised" })` in code or `layer-style: surface.raised;` in another Panda block.

```css
@panda layer-style surface.raised {
  @description "Elevated panel";
  background-color: panel;
  border: 1px solid;
  box-shadow: raised;
  &:hover {
    box-shadow: none;
  }
}
```

Here `panel` and `raised` are names of tokens from `@theme`. Use a dotted name and `.DEFAULT` for a group with a base style.

## `animation-style`

```css
@panda animation-style <name> { … }
```

Group reusable animation or transition declarations. Use it as `css({ animationStyle: "enter.soft" })` in code or `animation-style: enter.soft;` in another Panda block. This doesn't define keyframes; define those separately in CSS or Panda config.

```css
@panda animation-style enter.soft {
  animation-name: fade-in;
  animation-duration: 200ms;
  animation-timing-function: ease-out;
  @media (prefers-reduced-motion: reduce) {
    animation: none;
  }
}
```

## `recipe`

```css
@panda recipe <name> { … }
```

Define a named component style. Declarations and CSS nesting directly inside the recipe form its base. `@option <axis> <value> { … }` adds a variant, `@compound <axis>=<value> … { … }` styles a combination of variants, and `@defaults { axis: value; }` selects defaults. A recipe that uses `@slot` is a slot recipe for multi-part components. Use the generated `styled-system/recipes` API, e.g. `card({ density: "compact" })`.

```css
@panda recipe card {
  @description "A card with two densities";
  layer-style: surface.raised;
  text-style: heading.lg;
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

Recipe names aren't dotted and must start with a letter or underscore. Use `@panda config` for other options without CSS shorthand, such as `staticCss`.

## `@slot`

```css
@slot <name> { … }
```

Style one part of a multi-part component, such as Ark UI's `Dialog.Backdrop` and `Dialog.Content`. Use `@slot` directly inside a recipe, `@option`, or `@compound`. A recipe containing any `@slot` is a slot recipe, emitted as a Panda slot recipe. Use the generated function as `dialog({ size: "sm" })`, which returns a class name for each slot.

```css
@panda recipe dialog {
  @description "A modal dialog";
  @slot backdrop {
    position: fixed;
    inset: 0;
    @apply bg-black/50;
  }
  @slot content {
    @apply rounded-xl bg-background;
    &[data-state="open"] {
      opacity: 1;
    }
  }
  @option size sm {
    @slot content {
      max-width: 24rem;
    }
  }
  @option size md {
    @slot content {
      max-width: 32rem;
    }
  }
  @defaults {
    size: md;
  }
}
```

Slots are listed in order of first appearance: the base, then each `@option`, then each `@compound`. Repeating a slot in the same block merges its styles, and later declarations win. In a slot recipe, declarations and nested rules must be inside an `@slot` block, not directly in the recipe, `@option`, or `@compound`. Slot names use letters, digits, underscores, and hyphens. `@slot` can't be nested in another `@slot`, and isn't available in text, layer, or animation styles.

## `@compound`

```css
@compound <axis>=<value> <axis>=<value> … { … }
```

Add styles that apply only when every listed option is selected. Use it directly inside a recipe. Each pair must match an `@option` declared in the same recipe, and at least one pair is required. The block takes the same content as the recipe base: declarations in a plain recipe, `@slot` blocks in a slot recipe. It emits Panda's `compoundVariants`.

```css
@panda recipe alert {
  @slot root { padding: 1rem; }
  @slot icon { width: 1rem; }
  @option size sm { @slot root { padding: 0.5rem; } }
  @option tone danger { @slot root { color: red; } }
  @compound size=sm tone=danger {
    @slot root { border-color: red; }
  }
}
```

An option value of `true` or `false` is a boolean variant, so `@option solid true { … }` is selected with `solid: true` and `@compound solid=true …` matches it.

## `config`

```css
@panda config "./panda.json";
```

Load a plain Panda JSON config. The path is relative to the stylesheet with the directive, but settings such as `include` and `outdir` still resolve from the consuming project root. Use `@source` in shared CSS to declare scan paths relative to that stylesheet. JSON can define semantic tokens, `staticCss`, `strictTokens`, etc. Use a JS/TS config for JavaScript-backed transforms.

Pandatail merges distinct config files in the order their directives are first encountered, including in `@import` and `@reference`d stylesheets. Put the consuming project's `@panda config` after its imports to override settings from the shared stylesheet. Precedence, from lowest to highest: Panda presets → Tailwind and `@panda` styles → JSON configs → explicit Panda config → explicit CLI or API options. The standalone `tailwindPreset()` API reads the styles and recipes, not the project-level JSON configs.

## `@description`

```css
@description "…";
```

Attach a description to a text, layer, or animation style, or to a recipe (plain or slot). Use a single quoted string and no block. At most one is allowed, directly inside the `@panda` block (not inside `@option`, a selector, or a query).

## `@option`

```css
@option <axis> <value> { … }
```

Declare a variant directly inside a recipe. Repeat for each option on an axis, e.g. `@option size small { padding: 0.5rem; }`. An axis/value pair can't appear twice. The block accepts the same declarations, selectors, and queries as the recipe base, but not recipe metadata. In a slot recipe it contains only `@slot` blocks. The values `true` and `false` map to Panda's boolean variants.

## `@defaults`

```css
@defaults {
  axis: value;
}
```

Choose default variants directly inside a recipe, e.g. `@defaults { size: small; density: regular; }`. Each entry must match a declared `@option` in that recipe, for plain and slot recipes alike. One default per axis; these declarations aren't CSS properties.

## `@apply`

```css
@apply <utility> …;
```

Reuse Tailwind utilities inside any `@panda` style, recipe base, `@option`, or nested style body. Tailwind resolves the utility list against the entry stylesheet, including its imported theme and custom utilities. A utility can carry several values: `text-title` applies both `--text-title` and its `--text-title--line-height` when declared.

```css
@panda text-style heading {
  @apply text-title font-semibold;
}

@panda layer-style surface.raised {
  @apply bg-panel rounded-panel;
  &:hover {
    @apply bg-panel/80;
  }
}
```

Use `@theme static` for theme variables or keyframes that only the generated Panda CSS needs. Tailwind sorts each `@apply` list; a later declaration of the same property takes precedence unless an earlier one is `!important`. Panda doesn't preserve repeated CSS fallbacks or the exact cascade order of overlapping shorthand and conditional rules. Utilities that generate rules Panda can't represent are reported as errors. Tailwind's `@variant` directive isn't supported inside Panda blocks; use a variant utility such as `hover:bg-panel` or write a nested selector or query.

The companion suggests utilities as you type after `@apply` and reports unknown names when it can resolve the CSS theme. Go to Definition jumps to a CSS `@utility` or, for a theme-backed utility like `text-title`, to its authored theme declaration. Use `var(--color-panel)` or `token(colors.panel)` for an explicit reference to just one value. Use `pandatail check` to validate saved files against the full project, including plugins and config.

## Style bodies

- Use CSS property names, custom properties, and Panda style properties or shorthands. The composition properties `text-style`, `layer-style`, and `animation-style` select a named composition.
- Values may be plain CSS, Panda token names for the property (such as `background-color: panel`), `var(--color-panel)`, or explicit token paths like `token(colors.panel)`. `pandatail check` validates explicit no-fallback token paths and composition names against the resolved project. It doesn't assume a bare value is invalid CSS just because it could be a token.
- Nest selectors using `&`, as in `&:hover`. A selector without `&` is treated as a descendant. Nested query blocks are limited to `@media`, `@supports`, `@container`, and `@starting-style`.
- Go-to-definition also works for `var()`, explicit `token()` paths, named compositions, and bare tokens on supported Panda properties. If a separate Panda stylesheet relies on the entry for its tokens, keep that entry open or reference the token stylesheet directly. The companion follows CSS imports and references, but doesn't run plugins or simulate the CSS cascade.
- Style name segments and recipe axes/values use letters, digits, underscores, and hyphens. Composition names can be dotted; a name can't be both a leaf and a group. For example, use `surface.DEFAULT` and `surface.raised`, not `surface` and `surface.raised`.

## Where to put the directives

For definitions that should not appear in the Tailwind output, use a separate stylesheet and `@reference` it:

```css
/* app.css */
@import "tailwindcss";
@reference "./design.panda.css";

@theme static {
  --color-panel: #f4f4f5;
  --shadow-raised: 0 2px 6px #0002;
}
```

Put the `@panda` blocks in `design.panda.css`. `@theme static` ensures Tailwind emits variables used only by Panda. Inline `@panda` also works, but Tailwind's optimizer can warn about or retain unknown block at-rules. Import the generated `styled-system/styles.css` after Tailwind's CSS to use the Panda classes.
