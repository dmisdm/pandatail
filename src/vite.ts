import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Plugin, ViteDevServer } from "vite";
import { checkLoadedProject } from "./check";
import { formatCheckDiagnostic, PandatailDiagnosticError } from "./diagnostics";
import {
  createPandatailProject,
  writeProject,
  type PandatailOptions,
  type PandatailProject,
} from "./project";

export interface PandatailViteOptions extends Omit<PandatailOptions, "css"> {
  /** Tailwind v4 entry stylesheet. Resolved against Vite's `root` unless `cwd` is set. */
  css: string;
  /** Stylesheet to write, relative to the root. Default `<outdir>/styles.css`. */
  outfile?: string;
  /** Log what was generated. Default true in dev, false during `vite build`. */
  verbose?: boolean;
}

/**
 * Vite plugin: checks the project and generates `styled-system/` and the Panda
 * stylesheet before modules build, and keeps them up to date in dev.
 *
 * Panda config is passed as plugin options (`jsxStyleProps`, `outdir`, …);
 * `config` accepts anything else, as an object or a `panda.config.ts` path.
 */
export function pandatail(options: PandatailViteOptions): Plugin {
  const { outfile, verbose, ...projectOptions } = options;
  let root = process.cwd();
  let isServe = false;
  let project: PandatailProject | undefined;
  let dependencies = new Set<string>();
  let devServer: ViteDevServer | undefined;
  let hadError = false;
  let updates = Promise.resolve();
  let warn = console.warn;

  const log = (msg: string) => {
    if (verbose ?? isServe) console.log(`[pandatail] ${msg}`);
  };
  const load = async (watchFile: (file: string) => void) => {
    const cwd = resolve(projectOptions.cwd ?? root);
    const watched = new Set<string>();
    const remember = (file: string) => {
      const path = resolve(cwd, file);
      if (watched.has(path)) return;
      watched.add(path);
      dependencies.add(path);
      watchFile(path);
    };
    remember(projectOptions.css);
    if (typeof projectOptions.config === "string")
      remember(projectOptions.config);
    try {
      const next = await createPandatailProject({ ...projectOptions, cwd });
      for (const dep of next.dependencies) remember(dep);
      dependencies = watched;
      project = next;
      return next;
    } catch (error) {
      // Even if loading fails, watch the reported file so fixing it retries the load.
      if (error instanceof PandatailDiagnosticError) {
        for (const { file } of error.diagnostics) if (file) remember(file);
      }
      throw error;
    }
  };
  const run = (p: PandatailProject, codegen: boolean) => {
    const checked = checkLoadedProject(p);
    if (checked.diagnostics.some((issue) => issue.severity === "error")) {
      throw new PandatailDiagnosticError(checked.diagnostics);
    }
    const r = writeProject(p, checked, { codegen, outfile });
    if (r.diagnostics.some((issue) => issue.severity === "error")) {
      throw new PandatailDiagnosticError(r.diagnostics);
    }
    for (const issue of r.diagnostics)
      warn(`[pandatail] ${formatCheckDiagnostic(issue)}`);
    const rel = (f: string) => relative(p.cwd, f) || f;
    log(
      [
        `${r.files.length} source file(s)`,
        codegen ? `${r.artifacts} generated file(s) → ${rel(p.outdir)}/` : "",
        r.cssPath ? `css → ${rel(r.cssPath)}` : "",
      ]
        .filter(Boolean)
        .join(", "),
    );
  };

  const reportDevError = (server: ViteDevServer, error: unknown) => {
    hadError = true;
    const err = toViteError(error);
    server.config.logger.error(`[pandatail] ${err.message}`);
    server.ws.send({ type: "error", err: { ...err, plugin: "pandatail" } });
  };

  return {
    name: "pandatail",
    // Before other plugins resolve `styled-system/*` imports.
    enforce: "pre",

    configResolved(config) {
      root = config.root;
      isServe = config.command === "serve";
      warn = (message) => config.logger.warn(message);
    },

    async buildStart() {
      // Always rebuild from scratch: this also covers `vite build --watch`.
      const build = async () =>
        run(await load((file) => this.addWatchFile(file)), true);
      const server = isServe ? devServer : undefined;
      if (server) {
        // A bad stylesheet on startup shouldn't stop the dev server from watching for a fix.
        updates = updates
          .then(build)
          .catch((error) => reportDevError(server, error));
        await updates;
      } else {
        try {
          await build();
        } catch (error) {
          this.error(toViteError(error));
        }
      }
    },

    configureServer(server) {
      devServer = server;
      const pending = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;

      const flush = async () => {
        const changed = [...pending];
        pending.clear();
        const p = project;
        if (changed.length === 0) return;
        const reloadProject =
          !p || changed.some((file) => dependencies.has(file));
        try {
          if (reloadProject) {
            // CSS / config changed: tokens, conditions or sources may differ.
            run(await load((file) => server.watcher.add(file)), true);
          } else {
            for (const file of changed) {
              if (existsSync(file)) p.compiler.refreshFile(file);
              else p.compiler.removeFile(file);
            }
            run(p, false);
          }
          if (reloadProject || hadError)
            server.ws.send({ type: "full-reload" });
          hadError = false;
        } catch (error) {
          reportDevError(server, error);
        }
      };

      const onFsEvent = (file: string) => {
        const p = project;
        const abs = resolve(file);
        if (
          (p && abs.startsWith(p.outdir + sep)) ||
          abs.split(sep).includes("node_modules")
        )
          return;
        if (!dependencies.has(abs) && !p?.compiler.isSourceFile(abs)) return;
        pending.add(abs);
        clearTimeout(timer);
        timer = setTimeout(() => {
          updates = updates.then(flush);
        }, 40);
      };

      // Dependencies are registered via `addWatchFile` in buildStart.
      server.watcher.on("change", onFsEvent);
      server.watcher.on("add", onFsEvent);
      server.watcher.on("unlink", onFsEvent);
    },
  };
}

function toViteError(error: unknown) {
  const issue =
    error instanceof PandatailDiagnosticError
      ? error.diagnostics.find(
          (issue) => issue.severity === "error" && issue.file,
        )
      : undefined;
  const loc = issue?.location?.start;
  return {
    message: error instanceof Error ? error.message : String(error),
    stack:
      error instanceof PandatailDiagnosticError
        ? ""
        : error instanceof Error
          ? (error.stack ?? "")
          : "",
    id: issue?.file,
    loc: loc && { file: issue?.file, line: loc.line, column: loc.column - 1 },
  };
}

export default pandatail;
