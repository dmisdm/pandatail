import {
  bundleConfig,
  createConfigSnapshot,
  mergeConfigs,
} from "@pandacss/config";
import {
  createCompilerFromSnapshot,
  type NativeCompiler,
} from "@pandacss/compiler";
// `@pandacss/compiler`'s .d.ts re-exports these, but its runtime module does not.
import {
  applyConfigDefaults,
  collectParseDiagnostics,
  dedupeDiagnostics,
  formatDiagnostic,
  type Diagnostic,
} from "@pandacss/compiler-shared";
import presetBase from "@pandacss/preset-base";
import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { PandatailDiagnosticError } from "./diagnostics";
import { loadTailwind } from "./preset";
import type { CssScan } from "./scanCss";

type AnyConfig = Record<string, any>;

export interface PandatailOptions {
  /** Tailwind v4 entry stylesheet (`@import "tailwindcss"`, `@theme`, …). */
  css: string;
  /** Project root. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Optional overrides: a path to `panda.config.ts` or an inline config object.
   * Merged on top of the stylesheet and any `@panda config` JSON.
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
  /** Parsed stylesheet metadata, when loaded via `createPandatailProject`. */
  cssScan?: CssScan;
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
  if (!existsSync(cssPath)) {
    throw new PandatailDiagnosticError([
      {
        code: "css-entry",
        severity: "error",
        file: cssPath,
        message: `CSS entry not found: ${cssPath}`,
      },
    ]);
  }

  const tw = await loadTailwind({ cssPath }, preview);
  // The watchers ignore installed dependencies. Workspace links have already
  // been resolved to their real paths outside node_modules.
  const dependencies = tw.scan.files.filter(
    (file) => file === cssPath || !file.split(sep).includes("node_modules"),
  );

  const cssConfigFiles = tw.scan.panda?.configFiles ?? [];
  const cssConfigs = await Promise.all(cssConfigFiles.map(readCssConfig));
  dependencies.push(...cssConfigFiles);

  let user: AnyConfig = {};
  if (typeof opts.config === "string") {
    const file = resolve(cwd, opts.config);
    const bundled = await bundleConfig(file, cwd);
    user = bundled.config as AnyConfig;
    dependencies.push(file, ...bundled.dependencies);
  } else if (opts.config) {
    user = opts.config;
  }

  const configs = [...cssConfigs, user];
  const presets = await resolvePresets(
    configs.flatMap(({ presets }) => presets ?? []),
    cwd,
  );
  const overrides = configs.map(({ presets, ...rest }) => rest);

  const include =
    opts.include ??
    unique([
      ...(overrides.findLast((entry) => entry.include != null)?.include ?? [
        `./src/**/*.${DEFAULT_EXT}`,
      ]),
      ...tw.scan.sources.map((p) => sourceToGlob(p, cwd)),
    ]);
  const exclude =
    opts.exclude ??
    unique([
      ...(overrides.findLast((entry) => entry.exclude != null)?.exclude ?? []),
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

  // Lowest → highest. JSON configs override CSS definitions in import order;
  // the consumer's explicit config and options still have the final say.
  const merged = mergeConfigs([
    defaults,
    presetBase as AnyConfig,
    ...presets,
    tw.preset as AnyConfig,
    ...overrides,
    finalOverrides,
  ] as never) as AnyConfig;

  const config = applyConfigDefaults(merged, cwd) as AnyConfig;

  return {
    config,
    cwd,
    outdir: resolve(
      cwd,
      (config.outdir as string | undefined) ?? "styled-system",
    ),
    dependencies: unique(dependencies),
    warnings: tw.scan.warnings,
    cssScan: tw.scan,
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
export function buildProject(
  project: PandatailProject,
  opts: BuildOptions = {},
): BuildResult {
  return writeProject(project, scanProject(project), opts);
}

type ScannedProject = Pick<BuildResult, "files" | "diagnostics">;

export function scanProject({ compiler }: PandatailProject): ScannedProject {
  const files = compiler.scan();
  return {
    files,
    diagnostics: collectParseDiagnostics(compiler.parseFiles(files)),
  };
}

/** Emit from an already-scanned compiler, so a checker can run before writing. */
export function writeProject(
  { compiler, cwd, outdir }: PandatailProject,
  { files, diagnostics }: ScannedProject,
  opts: BuildOptions = {},
): BuildResult {
  let artifacts = 0;
  if (opts.codegen !== false) {
    artifacts = compiler.writeArtifacts({ outdir, cwd }).length;
  }

  let cssPath: string | undefined;
  if (opts.outfile !== false) {
    const outfile =
      opts.outfile ?? relative(cwd, resolve(outdir, "styles.css"));
    cssPath = compiler.writeCss({ outfile, cwd }).path;
  }
  return {
    files,
    artifacts,
    cssPath,
    diagnostics: dedupeDiagnostics([...diagnostics, ...compiler.diagnostics()]),
  };
}

export { formatDiagnostic };

// ---------------------------------------------------------------------------

async function readCssConfig(file: string): Promise<AnyConfig> {
  try {
    const config = JSON.parse(await readFile(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("expected a Panda config object");
    }
    for (const key of ["include", "exclude"] as const) {
      if (
        config[key] !== undefined &&
        (!Array.isArray(config[key]) ||
          config[key].some((value: unknown) => typeof value !== "string"))
      ) {
        throw new Error(`"${key}" must be an array of strings`);
      }
    }
    if (config.presets !== undefined && !Array.isArray(config.presets)) {
      throw new Error('"presets" must be an array');
    }
    if (
      config.theme !== undefined &&
      (!config.theme ||
        typeof config.theme !== "object" ||
        Array.isArray(config.theme))
    ) {
      throw new Error('"theme" must be an object');
    }
    return config;
  } catch (error) {
    throw new PandatailDiagnosticError([
      {
        code: "panda-config",
        severity: "error",
        file,
        message: `Could not load @panda config ${file}: ${(error as Error).message}`,
      },
    ]);
  }
}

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

async function resolvePresets(
  list: unknown[] | undefined,
  cwd: string,
): Promise<AnyConfig[]> {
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
