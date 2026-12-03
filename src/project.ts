import { bundleConfig, createConfigSnapshot, mergeConfigs } from "@pandacss/config";
import { createCompilerFromSnapshot, type NativeCompiler } from "@pandacss/compiler";
// `@pandacss/compiler`'s .d.ts re-exports these, but its runtime module does not.
import { applyConfigDefaults, formatDiagnostic, type Diagnostic } from "@pandacss/compiler-shared";
import presetBase from "@pandacss/preset-base";
import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { loadTailwind } from "./preset";

type AnyConfig = Record<string, any>;

export interface PandatailOptions {
  /** Tailwind v4 entry stylesheet (`@import "tailwindcss"`, `@theme`, …). */
  css: string;
  /** Project root. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Optional escape hatch for everything CSS can't express (recipes, patterns,
   * textStyles, custom utilities, …): a path to a `panda.config.ts`, or an
   * inline config object. Merged on top of what pandatail derives from the CSS.
   */
  config?: string | AnyConfig;
  /** Source globs for Panda to scan. Replaces the default and the config's `include`. */
  include?: string[];
  /** Source globs to skip. */
  exclude?: string[];
  /** Where generated code goes. Defaults to the config's `outdir`, else `styled-system`. */
  outdir?: string;
  /**
   * Panda `jsxFramework` (default `"react"`). Required for JSX style props and
   * the generated `styled-system/jsx` factory. `false` disables JSX codegen.
   */
  jsxFramework?: "react" | "solid" | "preact" | "vue" | "qwik" | false;
  /** Allow style props on JSX components, e.g. `<Box bg="brand.500" p="4" />`. Panda defaults to true. */
  jsxStyleProps?: "all" | "minimal" | "none";
  /** Emit Panda's CSS reset. Default false (Tailwind ships preflight). */
  preflight?: boolean;
  /** Panda `importMap`; where generated modules are imported from. */
  importMap?: string | Record<string, string>;
  /** Class name prefix. */
  prefix?: string;
  /** Hash class names and CSS variables. */
  hash?: boolean | { cssVar?: boolean; className?: boolean };
  /** Minify the generated stylesheet. */
  minify?: boolean;
}

export interface PandatailProject {
  compiler: NativeCompiler;
  /** The fully merged config the compiler was built from. */
  config: AnyConfig;
  cwd: string;
  /** Absolute. */
  outdir: string;
  /** Files whose change means the project must be recreated (CSS + config). */
  dependencies: string[];
  /** Non-fatal things pandatail could not translate from the CSS. */
  warnings: string[];
}

const DEFAULT_EXT = "{js,jsx,ts,tsx,mdx}";

/**
 * Build a Panda compiler in memory from a Tailwind stylesheet, with no
 * `panda.config.ts` required.
 */
export async function createPandatailProject(
  opts: PandatailOptions,
): Promise<PandatailProject> {
  const project = await resolvePandatailConfig(opts);
  const compiler = createCompilerFromSnapshot(
    createConfigSnapshot(project.config as never) as never,
  );
  return { compiler, ...project };
}

export async function resolvePandatailConfig(
  opts: PandatailOptions,
  preview = false,
) {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const cssPath = resolve(cwd, opts.css);
  if (!existsSync(cssPath)) throw new Error(`pandatail: CSS entry not found: ${cssPath}`);

  const tw = await loadTailwind({ cssPath }, preview);
  const dependencies = [...tw.scan.files];

  let user: AnyConfig = {};
  if (typeof opts.config === "string") {
    const file = resolve(cwd, opts.config);
    const bundled = await bundleConfig(file, cwd);
    user = bundled.config as AnyConfig;
    dependencies.push(file, ...bundled.dependencies);
  } else if (opts.config) {
    user = opts.config;
  }

  const { presets: userPresetList, ...userRest } = user;
  const userPresets = await resolvePresets(userPresetList, cwd);

  const include =
    opts.include ??
    unique([
      ...((userRest.include as string[] | undefined) ?? [`./src/**/*.${DEFAULT_EXT}`]),
      ...tw.scan.sources.map((p) => sourceToGlob(p, cwd)),
    ]);
  const exclude =
    opts.exclude ??
    unique([
      ...((userRest.exclude as string[] | undefined) ?? []),
      ...tw.scan.excludes.map((p) => sourceToGlob(p, cwd)),
    ]);

  const defaults: AnyConfig = {
    cwd,
    preflight: false, // Tailwind already ships preflight
    jsxFramework: "react",
    jsxStyleProps: "all",
    outdir: "styled-system",
  };
  const finalOverrides: AnyConfig = { include, exclude, cwd };
  // Explicit options beat everything, including the user's config file.
  for (const key of [
    "outdir",
    "jsxFramework",
    "jsxStyleProps",
    "preflight",
    "importMap",
    "prefix",
    "hash",
    "minify",
  ] as const) {
    if (opts[key] !== undefined) finalOverrides[key] = opts[key];
  }

  // Lowest → highest precedence. Tailwind's preset sits above any user
  // presets (so `@theme` wins over e.g. preset-panda) but below the user's own
  // config object.
  const merged = mergeConfigs([
    defaults,
    presetBase as AnyConfig,
    ...userPresets,
    tw.preset as AnyConfig,
    userRest,
    finalOverrides,
  ] as never) as AnyConfig;

  const config = applyConfigDefaults(merged, cwd) as AnyConfig;

  return {
    config,
    cwd,
    outdir: resolve(cwd, (config.outdir as string | undefined) ?? "styled-system"),
    dependencies: unique(dependencies),
    warnings: tw.scan.warnings,
  };
}

export interface BuildResult {
  files: string[];
  artifacts: number;
  /** Absolute path of the written stylesheet, if CSS was written. */
  cssPath?: string;
  diagnostics: Diagnostic[];
}

export interface BuildOptions {
  /** Write generated code (`styled-system/`). Default true. */
  codegen?: boolean;
  /** Write the stylesheet here (relative to project cwd). `false` to skip. Default `<outdir>/styles.css`. */
  outfile?: string | false;
}

/** Scan + parse sources, then write the artifacts and/or stylesheet. */
export function buildProject(project: PandatailProject, opts: BuildOptions = {}): BuildResult {
  const { compiler, cwd, outdir } = project;
  const files = compiler.scan();
  compiler.parseFiles(files);

  let artifacts = 0;
  if (opts.codegen !== false) {
    artifacts = compiler.writeArtifacts({ outdir, cwd }).length;
  }

  let cssPath: string | undefined;
  if (opts.outfile !== false) {
    const outfile = opts.outfile ?? relative(cwd, resolve(outdir, "styles.css"));
    cssPath = compiler.writeCss({ outfile, cwd }).path;
  }
  return { files, artifacts, cssPath, diagnostics: compiler.diagnostics() };
}

export { formatDiagnostic };

// ---------------------------------------------------------------------------

/** `@source "../ui"` → a glob Panda's scanner understands. */
function sourceToGlob(path: string, cwd: string): string {
  const rel = relative(cwd, path).split("\\").join("/");
  const p = rel.startsWith(".") ? rel : `./${rel}`;
  const hasGlob = /[*?{}\[\]]/.test(p);
  if (!hasGlob && existsSync(path) && statSync(path).isDirectory()) {
    return `${p}/**/*.${DEFAULT_EXT}`;
  }
  return p;
}

async function resolvePresets(list: unknown[] | undefined, cwd: string): Promise<AnyConfig[]> {
  const out: AnyConfig[] = [];
  for (const entry of list ?? []) {
    const preset = await loadPreset(entry, cwd);
    const { presets, ...rest } = preset;
    out.push(...(await resolvePresets(presets, cwd)), rest);
  }
  return out;
}

async function loadPreset(entry: unknown, cwd: string): Promise<AnyConfig> {
  const value = await entry;
  if (typeof value !== "string") return value as AnyConfig;
  const req = createRequire(resolve(cwd, "__pandatail_anchor__"));
  let mod: any;
  try {
    mod = await import(req.resolve(value));
  } catch {
    mod = await import(value);
  }
  return (mod.default ?? mod.preset ?? mod) as AnyConfig;
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
