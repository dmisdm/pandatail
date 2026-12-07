import { definePreset } from "@pandacss/dev";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  loadTailwindDesignSystem,
  themeEntries,
  tokensFromTheme,
  type ExtractedToken,
} from "./extract";
import type { PandaTokenCategory } from "./namespaces";
import { scanCss, type CssScan, type PandaRuleSite } from "./scanCss";
import { pandaApplyProbes, type TailwindGlobalVars } from "./tailwindApply";

export interface TailwindPresetOptions {
  /**
   * Inline Tailwind v4 CSS source. Either this or {@link cssPath} must be set.
   */
  css?: string;
  /**
   * Path to the user's Tailwind entry CSS (the file containing
   * `@import "tailwindcss"` and any `@theme {}` blocks).
   */
  cssPath?: string;
  /**
   * Base directory for resolving CSS imports.
   */
  base?: string;
}

/** Nested object shape Panda's token category map expects. */
type TokenTree = { [k: string]: TokenTree | { value: string } };

/**
 * Everything pandatail learns from a Tailwind entry stylesheet: the Panda
 * preset (tokens, conditions and `@panda` styles) and the project info that
 * the config-less compiler uses.
 */
export interface LoadedTailwind {
  preset: ReturnType<typeof buildPreset>;
  scan: CssScan;
  tokens: ExtractedToken[];
}

/**
 * Load a Tailwind v4 stylesheet (via Tailwind's own design-system loader, so
 * `@import`, `@theme` and `@plugin` behave exactly as they do in Tailwind) and
 * project it into Panda.
 */
export async function loadTailwind(
  opts: TailwindPresetOptions,
  preview = false,
): Promise<LoadedTailwind> {
  let css: string;
  let base: string;
  let file: string | undefined;
  if (opts.css != null) {
    css = opts.css;
    base = opts.base ?? process.cwd();
  } else if (opts.cssPath != null) {
    file = resolve(opts.cssPath);
    css = await readFile(file, "utf8");
    base = dirname(file);
  } else {
    throw new Error("pandatail: provide either `css` or `cssPath`");
  }
  const rootVariables = preview ? new Map<string, string>() : undefined;
  const pandaRules: PandaRuleSite[] = [];
  const scan = scanCss({ css, base, file }, rootVariables, (site) =>
    pandaRules.push(site),
  );
  const probes = pandaApplyProbes(pandaRules);
  const ds = await loadTailwindDesignSystem({
    css: css + (probes?.css ?? ""),
    base,
  }).catch((error) => {
    throw probes ? probes.loadError(error) : error;
  });
  const expanded = probes?.expand(ds);
  if (scan.panda && expanded) scan.panda.theme = expanded.theme;
  const theme = themeEntries(ds);
  const tokens = tokensFromTheme(theme, ds.theme.prefix);
  const variables = rootVariables && new Map([...theme, ...rootVariables]);
  const presetTokens = variables
    ? tokens.map((token) => ({
        ...token,
        value: resolvePreviewValue(token.value, variables),
      }))
    : tokens;
  return {
    preset: buildPreset(presetTokens, scan, expanded?.globalVars),
    scan,
    tokens,
  };
}

/**
 * Build a PandaCSS preset whose token layer references the CSS custom
 * properties that Tailwind v4 emits from the user's `@theme` blocks, and whose
 * conditions mirror the stylesheet's `@custom-variant`s. Includes the theme
 * entries declared with `@panda` (not the project-level JSON configs).
 *
 * Tailwind owns the values; Panda owns the typed API. There is no value
 * duplication: every Panda token resolves to `var(--<tailwind-name>)`.
 */
export async function tailwindPreset(opts: TailwindPresetOptions) {
  return (await loadTailwind(opts)).preset;
}

function resolvePreviewValue(
  value: string,
  variables: ReadonlyMap<string, string>,
  resolving = new Set<string>(),
): string {
  // Expand simple references (including inside calc()), but not quoted text or unresolved aliases.
  return value.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w-])var\(\s*(--[\w-]+)\s*\)/gi,
    (match, name?: string) => {
      if (name === undefined || resolving.has(name)) return match;
      const definition = variables.get(name);
      if (definition === undefined) return match;
      resolving.add(name);
      const resolved = resolvePreviewValue(definition, variables, resolving);
      resolving.delete(name);
      return resolved;
    },
  );
}

function buildPreset(
  tokens: ExtractedToken[],
  scan: CssScan,
  globalVars?: TailwindGlobalVars,
) {
  // Breakpoints feed `theme.breakpoints` (Panda's media-query generator),
  // not `theme.tokens.breakpoints` (typed token references for style props).
  // The two layers don't overlap — split them here.
  const breakpoints: Record<string, string> = {};
  const tokenTokens: ExtractedToken[] = [];
  for (const t of tokens) {
    if (t.category === "breakpoints") {
      breakpoints[t.path.join("-")] = t.value;
    } else {
      tokenTokens.push(t);
    }
  }

  const tokensByCategory = groupByCategory(tokenTokens);
  const theme: Record<string, TokenTree> = {};
  for (const [category, list] of Object.entries(tokensByCategory)) {
    theme[category] = buildTree(list, category);
  }

  const preset = definePreset({
    name: "tailwind",
    theme: {
      tokens: theme as Record<string, any>,
      breakpoints,
      ...(scan.panda ? { extend: scan.panda.theme } : {}),
    },
    ...(globalVars && Object.keys(globalVars).length ? { globalVars } : {}),
  });
  // `extend` so a Tailwind `dark` variant overrides preset-base's `dark`
  // condition rather than replacing the whole conditions map.
  if (Object.keys(scan.conditions).length > 0) {
    (preset as { conditions?: unknown }).conditions = {
      extend: scan.conditions,
    };
  }
  return preset;
}

function groupByCategory(
  tokens: ExtractedToken[],
): Partial<Record<PandaTokenCategory, ExtractedToken[]>> {
  const out: Partial<Record<PandaTokenCategory, ExtractedToken[]>> = {};
  for (const t of tokens) {
    (out[t.category] ??= []).push(t);
  }
  return out;
}

function buildTree(tokens: ExtractedToken[], category: string): TokenTree {
  const root: TokenTree = {};
  for (const t of tokens) {
    let cursor: TokenTree = root;
    for (let i = 0; i < t.path.length - 1; i++) {
      const seg = t.path[i]!;
      const next = cursor[seg];
      if (next && "value" in next) {
        // A leaf already lives here but this token wants to nest *under* it.
        // Panda can't represent a token that is both a value and a group, so
        // fail loudly rather than silently overwriting one with the other.
        throw new Error(
          `pandatail: token path collision in '${category}' at ` +
            `'${t.path.slice(0, i + 1).join(".")}': ` +
            `'${t.path.join(".")}' nests under a token that is already a leaf.`,
        );
      }
      if (!next) {
        const fresh: TokenTree = {};
        cursor[seg] = fresh;
        cursor = fresh;
      } else {
        cursor = next;
      }
    }
    const leaf = t.path[t.path.length - 1]!;
    const existing = cursor[leaf];
    if (existing && !("value" in existing)) {
      // The mirror image: a group already lives here but this token wants the
      // same name as a leaf.
      throw new Error(
        `pandatail: token path collision in '${category}' at ` +
          `'${t.path.join(".")}': a leaf token clashes with an existing group.`,
      );
    }
    cursor[leaf] = { value: t.value };
  }
  return root;
}
