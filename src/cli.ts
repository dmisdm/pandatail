#!/usr/bin/env node
import { existsSync, watch } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  buildProject,
  createPandatailProject,
  formatDiagnostic,
  type BuildResult,
  type PandatailOptions,
  type PandatailProject,
} from "./project";
import { runPandatailStudio } from "./studio";

const HELP = `pandatail: run Panda from a Tailwind v4 stylesheet, no panda.config.ts needed

Usage
  pandatail <command> --css <entry.css> [options]

Commands
  build     generate styled-system/ and the stylesheet (default)
  codegen   generate styled-system/ only
  cssgen    write the stylesheet only
  watch     build, then rebuild on change
  studio    open Panda Studio with live tokens and source usage (Panda >= 2.4)

Options
  -c, --css <file>      Tailwind entry stylesheet (required)
  -o, --out <file>      stylesheet to write (default: <outdir>/styles.css)
      --config <file>   optional panda.config.ts merged on top of the CSS
      --outdir <dir>    generated code directory (default: styled-system)
  -i, --include <glob>  source glob to scan; repeatable
      --cwd <dir>       project root (default: current directory)
      --port <port>     Studio port (default: 6420)
      --no-open         print the Studio link without opening a browser
  -h, --help
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      css: { type: "string", short: "c" },
      out: { type: "string", short: "o" },
      config: { type: "string" },
      outdir: { type: "string" },
      include: { type: "string", short: "i", multiple: true },
      cwd: { type: "string" },
      port: { type: "string" },
      "no-open": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0] ?? "build";
  if (
    values.help ||
    !["build", "codegen", "cssgen", "watch", "studio"].includes(command)
  ) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }
  if (!values.css) {
    console.error("pandatail: --css <entry.css> is required\n");
    console.error(HELP);
    process.exit(1);
  }

  const options: PandatailOptions = {
    css: values.css,
    cwd: values.cwd,
    config: values.config,
    outdir: values.outdir,
    include: values.include,
  };
  if (command === "studio") {
    process.exitCode = await runPandatailStudio(options, {
      port: values.port,
      noOpen: values["no-open"],
    });
    return;
  }

  const buildOpts = {
    codegen: command !== "cssgen",
    outfile: command === "codegen" ? (false as const) : values.out,
  };

  let project = await load(options);
  report(project, run(project, buildOpts));
  if (command !== "watch") return;

  // --- watch -------------------------------------------------------------
  console.log("pandatail: watching for changes…");
  const ignored = (path: string) =>
    path.split(sep).some((s) => s === "node_modules" || s === ".git") ||
    path.startsWith(project.outdir);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set<string>();

  const flush = async () => {
    const changed = [...pending];
    pending.clear();
    try {
      if (changed.some((p) => project.dependencies.includes(p))) {
        project = await load(options);
        report(project, run(project, buildOpts));
        return;
      }
      for (const file of changed) {
        if (existsSync(file)) project.compiler.refreshFile(file);
        else project.compiler.removeFile(file);
      }
      report(project, run(project, { ...buildOpts, codegen: false }), true);
    } catch (e) {
      console.error(`pandatail: ${(e as Error).message}`);
    }
  };

  watch(project.cwd, { recursive: true }, (_event, name) => {
    if (!name) return;
    const abs = resolve(project.cwd, name.toString());
    if (ignored(abs)) return;
    const isDep = project.dependencies.includes(abs);
    if (!isDep && !project.compiler.isSourceFile(abs)) return;
    pending.add(abs);
    clearTimeout(timer);
    timer = setTimeout(flush, 60);
  });
  await new Promise(() => {});
}

async function load(options: PandatailOptions) {
  const project = await createPandatailProject(options);
  for (const w of project.warnings) console.warn(`pandatail: warning: ${w}`);
  return project;
}

function run(project: PandatailProject, opts: Parameters<typeof buildProject>[1]) {
  return buildProject(project, opts);
}

function report(project: PandatailProject, r: BuildResult, quiet = false) {
  for (const d of r.diagnostics) console.warn(formatDiagnostic(d));
  const rel = (p: string) => relative(project.cwd, p) || p;
  const parts = [`${r.files.length} source file(s)`];
  if (r.artifacts) parts.push(`${r.artifacts} generated file(s) → ${rel(project.outdir)}/`);
  if (r.cssPath) parts.push(`css → ${rel(r.cssPath)}`);
  if (!quiet || r.cssPath) console.log(`pandatail: ${parts.join(", ")}`);
}

main().catch((e) => {
  console.error(`pandatail: ${(e as Error).message}`);
  process.exit(1);
});
