import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";
import {
  buildProject,
  createPandatailProject,
  formatDiagnostic,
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
 * Vite plugin: generates `styled-system/` and the Panda stylesheet before the
 * module graph is built, and keeps both up to date while the dev server runs.
 *
 * Panda config is passed as plugin options (`jsxStyleProps`, `outdir`, …);
 * `config` accepts anything else, as an object or a `panda.config.ts` path.
 */
export function pandatail(options: PandatailViteOptions): Plugin {
  const { outfile, verbose, ...projectOptions } = options;
  let root = process.cwd();
  let isServe = false;
  let project: PandatailProject | undefined;

  const log = (msg: string) => {
    if (verbose ?? isServe) console.log(`[pandatail] ${msg}`);
  };
  const load = async () => {
    const p = await createPandatailProject({ cwd: root, ...projectOptions });
    for (const w of p.warnings) console.warn(`[pandatail] warning: ${w}`);
    project = p;
    return p;
  };
  const run = (p: PandatailProject, codegen: boolean) => {
    const r = buildProject(p, { codegen, outfile: outfile ?? undefined });
    for (const d of r.diagnostics) console.warn(formatDiagnostic(d));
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

  return {
    name: "pandatail",
    // Before other plugins resolve `styled-system/*` imports.
    enforce: "pre",

    configResolved(config) {
      root = config.root;
      isServe = config.command === "serve";
    },

    async buildStart() {
      // Always rebuild from scratch: this also covers `vite build --watch`.
      const p = await load();
      run(p, true);
      for (const dep of p.dependencies) this.addWatchFile(dep);
    },

    configureServer(server) {
      const pending = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let chain: Promise<void> = Promise.resolve();

      const flush = async () => {
        const changed = [...pending];
        pending.clear();
        const p = project;
        if (!p || changed.length === 0) return;
        try {
          if (changed.some((f) => p.dependencies.includes(f))) {
            // CSS / config changed: tokens, conditions or sources may differ.
            const next = await load();
            server.watcher.add(next.dependencies);
            run(next, true);
            server.ws.send({ type: "full-reload" });
            return;
          }
          for (const f of changed) {
            if (existsSync(f)) p.compiler.refreshFile(f);
            else p.compiler.removeFile(f);
          }
          run(p, false);
        } catch (e) {
          server.config.logger.error(`[pandatail] ${(e as Error).message}`);
        }
      };

      const onFsEvent = (file: string) => {
        const p = project;
        if (!p) return;
        const abs = resolve(file);
        if (abs.startsWith(p.outdir + sep) || abs.split(sep).includes("node_modules")) return;
        if (!p.dependencies.includes(abs) && !p.compiler.isSourceFile(abs)) return;
        pending.add(abs);
        clearTimeout(timer);
        timer = setTimeout(() => {
          chain = chain.then(flush);
        }, 40);
      };

      // Dependencies are registered via `addWatchFile` in buildStart.
      server.watcher.on("change", onFsEvent);
      server.watcher.on("add", onFsEvent);
      server.watcher.on("unlink", onFsEvent);
    },
  };
}

export default pandatail;
