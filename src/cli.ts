#!/usr/bin/env node
import { existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  checkLoadedProject,
  checkProject,
  projectIssues,
  type CheckResult,
} from "./check";
import { formatCheckDiagnostic, PandatailDiagnosticError } from "./diagnostics";
import {
  createPandatailProject,
  writeProject,
  type BuildOptions,
  type PandatailOptions,
  type PandatailProject,
} from "./project";
import { runPandatailStudio } from "./studio";

const HELP = `pandatail: run Panda from a Tailwind v4 stylesheet, no panda.config.ts needed

Usage
  pandatail [command] (--css <entry.css> | --shadcn) [options]
  pandatail lsp [--stdio]

Commands
  build     generate styled-system/ and the stylesheet (default)
  codegen   generate styled-system/ only
  cssgen    write the stylesheet only
  watch     build, then rebuild on change
  studio    open Panda Studio with live tokens and source usage (Panda >= 2.4)
  check     validate the CSS DSL and project usage without writing files
  lsp       run the Pandatail companion language server over stdio

Options
  -c, --css <file>      Tailwind entry stylesheet (overrides --shadcn)
      --shadcn          read the stylesheet from components.json (tailwind.css)
  -o, --out <file>      stylesheet to write (default: <outdir>/styles.css)
      --config <file>   optional panda.config.ts merged on top of the CSS
      --outdir <dir>    generated code directory (default: styled-system)
  -i, --include <glob>  source glob to scan; repeatable
      --cwd <dir>       project root (default: current directory)
      --port <port>     Studio port (default: 6420)
      --no-open         print the Studio link without opening a browser
      --json            print check diagnostics as JSON
      --warnings-as-errors  fail check if it finds warnings
  -h, --help
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      css: { type: "string", short: "c" },
      shadcn: { type: "boolean" },
      out: { type: "string", short: "o" },
      config: { type: "string" },
      outdir: { type: "string" },
      include: { type: "string", short: "i", multiple: true },
      cwd: { type: "string" },
      port: { type: "string" },
      "no-open": { type: "boolean" },
      json: { type: "boolean" },
      "warnings-as-errors": { type: "boolean" },
      stdio: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0] ?? "build";
  if (
    values.help ||
    !["build", "codegen", "cssgen", "watch", "studio", "check", "lsp"].includes(
      command,
    )
  ) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }
  if (command === "lsp") {
    const { runLanguageServer } = await import("./languageServer");
    runLanguageServer();
    return;
  }
  const entry = () =>
    values.css ?? (values.shadcn ? readShadcnCss(values.cwd) : undefined);
  const projectOptions = {
    cwd: values.cwd,
    config: values.config,
    outdir: values.outdir,
    include: values.include,
  };
  if (command === "check") {
    let result: CheckResult;
    try {
      const css = await entry();
      if (!css) throw new Error("--css <entry.css> or --shadcn is required");
      result = await checkProject({ ...projectOptions, css });
    } catch (error) {
      const file =
        values.shadcn && values.css === undefined
          ? resolve(values.cwd ?? process.cwd(), "components.json")
          : undefined;
      result = { files: [], diagnostics: projectIssues(error, file) };
    }
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const issue of result.diagnostics)
        console.error(formatCheckDiagnostic(issue));
      console.log(
        `pandatail: checked ${result.files.length} source file(s); ${result.diagnostics.length} diagnostic(s)`,
      );
    }
    process.exitCode = result.diagnostics.some(
      (issue) =>
        issue.severity === "error" ||
        (values["warnings-as-errors"] && issue.severity === "warning"),
    )
      ? 1
      : 0;
    return;
  }
  const css = await entry();
  if (!css) {
    console.error("pandatail: --css <entry.css> or --shadcn is required\n");
    console.error(HELP);
    process.exit(1);
  }

  const options: PandatailOptions = { ...projectOptions, css };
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

  let project = await createPandatailProject(options);
  run(project, buildOpts);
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
        project = await createPandatailProject(options);
        run(project, buildOpts);
        return;
      }
      for (const file of changed) {
        if (existsSync(file)) project.compiler.refreshFile(file);
        else project.compiler.removeFile(file);
      }
      run(project, { ...buildOpts, codegen: false }, true);
    } catch (error) {
      reportError(error);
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

async function readShadcnCss(cwd = process.cwd()): Promise<string> {
  const file = resolve(cwd, "components.json");
  const source = await readFile(file, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw new Error(
        `--shadcn could not find ${file}. Set --cwd to the shadcn workspace or pass --css.`,
      );
    },
  );
  let config: { tailwind?: { css?: unknown } } | null;
  try {
    config = JSON.parse(source);
  } catch (error) {
    throw new Error(`invalid JSON in ${file}: ${(error as Error).message}`);
  }
  const css = config?.tailwind?.css;
  if (typeof css !== "string" || !css.trim()) {
    throw new Error(
      `--shadcn requires a non-empty "tailwind.css" path in ${file}. Set it or pass --css.`,
    );
  }
  return resolve(cwd, css);
}

function run(project: PandatailProject, opts: BuildOptions, quiet = false) {
  const checked = checkLoadedProject(project);
  if (checked.diagnostics.some((issue) => issue.severity === "error")) {
    throw new PandatailDiagnosticError(checked.diagnostics);
  }
  const r = writeProject(project, checked, opts);
  if (r.diagnostics.some((issue) => issue.severity === "error")) {
    throw new PandatailDiagnosticError(r.diagnostics);
  }
  for (const d of r.diagnostics) console.warn(formatCheckDiagnostic(d));
  const rel = (p: string) => relative(project.cwd, p) || p;
  const parts = [`${r.files.length} source file(s)`];
  if (r.artifacts)
    parts.push(`${r.artifacts} generated file(s) → ${rel(project.outdir)}/`);
  if (r.cssPath) parts.push(`css → ${rel(r.cssPath)}`);
  if (!quiet || r.cssPath) console.log(`pandatail: ${parts.join(", ")}`);
}

function reportError(error: unknown) {
  if (error instanceof PandatailDiagnosticError) {
    for (const issue of error.diagnostics)
      console.error(formatCheckDiagnostic(issue));
  } else {
    console.error(
      `pandatail: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

main().catch((error) => {
  reportError(error);
  process.exitCode = 1;
});
