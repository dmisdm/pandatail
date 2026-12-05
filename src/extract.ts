import { __unstable__loadDesignSystem } from "@tailwindcss/node";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { deriveTokenPath, matchNamespace, type PandaTokenCategory } from "./namespaces";
import { synthesiseDerivedTokens } from "./derivedScales";

/**
 * A single Tailwind theme entry resolved to its CSS-variable reference and
 * the Panda category it should be projected into.
 */
export interface ExtractedToken {
  /**
   * Source CSS variable. Informational — kept so consumers can introspect
   * which Tailwind var a Panda token came from. The actual Panda token value
   * is in {@link ExtractedToken.value}.
   */
  cssVar: string;
  /**
   * Value Panda should emit for this token. Typically `var(--color-blue-500)`
   * (a reference to Tailwind's CSS variable, so user overrides flow through),
   * but synthesised tokens may use `calc(...)` or literal expressions.
   */
  value: string;
  /** Panda token category, e.g. `colors`. */
  category: PandaTokenCategory;
  /**
   * Nested path inside the category, as an array of segments. Stored as
   * segments (not a dot-joined string) so step names containing literal
   * dots — `spacing.0.5` is a *single* leaf at path `['0.5']`, not a leaf
   * nested under `0` — round-trip without ambiguity.
   */
  path: string[];
}

export interface ExtractOptions {
  /**
   * Inline CSS source. Typically `@import "tailwindcss";` plus any `@theme {}`
   * blocks the user has authored. Required.
   */
  css: string;
  /**
   * Base directory for resolving `@import` / `@source` relative paths.
   * Defaults to `process.cwd()`.
   */
  base?: string;
}

/**
 * Load a Tailwind v4 design system from CSS source and project its resolved
 * theme into a flat list of {@link ExtractedToken}s ready for Panda.
 */
export async function extractTokens(opts: ExtractOptions): Promise<ExtractedToken[]> {
  const ds = await loadTailwindDesignSystem(opts);
  return tokensFromTheme(themeEntries(ds), ds.theme.prefix);
}

export type TailwindDesignSystem = Awaited<ReturnType<typeof __unstable__loadDesignSystem>>;

export function loadTailwindDesignSystem({
  css,
  base,
}: ExtractOptions): Promise<TailwindDesignSystem> {
  return __unstable__loadDesignSystem(css, {
    base: resolve(base ?? process.cwd()),
  });
}

export function themeEntries(ds: TailwindDesignSystem): Map<string, string> {
  return new Map(Array.from(ds.theme.entries(), ([key, entry]) => [key, entry.value]));
}

export function tokensFromTheme(
  themeEntries: ReadonlyMap<string, string>,
  prefix?: string | null,
): ExtractedToken[] {
  const out: ExtractedToken[] = [];
  const marker = prefix ? `--${prefix}-` : "--";
  for (const [key, rawValue] of themeEntries) {
    // Keep the emitted variable, but resolve Panda token paths without the Tailwind prefix.
    const matched = matchNamespace(key.startsWith(marker) ? `--${key.slice(marker.length)}` : key);
    if (!matched) continue;
    if (matched.rest === "DEFAULT") continue;
    out.push({
      cssVar: key,
      // Breakpoints feed `@media (min-width: …)`, which doesn't accept
      // `var()`. Everything else routes through the CSS variable so user
      // @theme overrides flow through at runtime.
      value: matched.mapping.category === "breakpoints" ? rawValue : `var(${key})`,
      category: matched.mapping.category,
      path: deriveTokenPath(matched.rest),
    });
  }
  const spacing = `${marker}spacing`;
  out.push(...synthesiseDerivedTokens(themeEntries.has(spacing) ? spacing : undefined));
  return out;
}

/** Convenience: load CSS from a file path then extract. */
export async function extractTokensFromFile(path: string): Promise<ExtractedToken[]> {
  const css = await readFile(path, "utf8");
  return extractTokens({ css, base: dirname(resolve(path)) });
}
