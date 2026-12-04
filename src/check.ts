import { dedupeDiagnostics, type Diagnostic } from "@pandacss/compiler-shared";
import { dirname, resolve } from "node:path";
import { PandatailDiagnosticError } from "./diagnostics";
import {
  createPandatailProject,
  scanProject,
  type PandatailOptions,
  type PandatailProject,
} from "./project";
import { scanCss } from "./scanCss";

export interface CheckResult {
  /** Source files Panda scanned. CSS/config issues are also included in diagnostics. */
  files: string[];
  diagnostics: Diagnostic[];
}

/** Check an unsaved stylesheet without reading any project dependencies. */
export function checkPandaDocument(css: string, file: string): Diagnostic[] {
  return scanCss({
    css,
    base: dirname(file),
    file,
    recover: true,
    followImports: false,
  }).diagnostics.filter((issue) => issue.severity === "error");
}

/** Validate the resolved stylesheet and scan usages without generating artifacts. */
export async function checkProject(
  options: PandatailOptions,
): Promise<CheckResult> {
  try {
    return checkLoadedProject(await createPandatailProject(options));
  } catch (error) {
    return {
      files: [],
      diagnostics: projectIssues(
        error,
        resolve(options.cwd ?? process.cwd(), options.css),
      ),
    };
  }
}

/** Check the loaded compiler and leave its source usages ready for emission. */
export function checkLoadedProject(project: PandatailProject): CheckResult {
  const { files, diagnostics } = scanProject(project);
  return {
    files,
    diagnostics: dedupeDiagnostics([
      ...(project.cssScan?.diagnostics ?? []),
      ...checkReferences(project),
      ...diagnostics,
      ...project.compiler.diagnostics(),
    ]),
  };
}

export function projectIssues(error: unknown, file?: string): Diagnostic[] {
  if (error instanceof PandatailDiagnosticError)
    return dedupeDiagnostics(error.diagnostics);
  return [
    {
      code: "project-load",
      severity: "error",
      file,
      message: error instanceof Error ? error.message : String(error),
    },
  ];
}

function checkReferences(project: PandatailProject): Diagnostic[] {
  const references = project.cssScan?.panda?.references ?? [];
  if (!references.length) return [];
  const spec = project.compiler.spec();
  return references.flatMap(({ category, name, ...site }) => {
    if (category === "tokens") {
      return Object.hasOwn(spec.tokens.values, name)
        ? []
        : [
            {
              ...site,
              severity: "error" as const,
              code: "panda-token-reference",
              message: `Unknown Panda token: ${name}. Use a full token path, or var() for a CSS variable.`,
            },
          ];
    }
    const property = category.slice(0, -1);
    const names = spec.utilities.properties[property]?.literals ?? [];
    if (names.includes(name)) return [];
    const choices = names.slice(0, 5).join(", ");
    return [
      {
        ...site,
        severity: "error" as const,
        code: "panda-composition-reference",
        message: `Unknown ${property}: ${name}.${choices ? ` Available: ${choices}.` : ""}`,
      },
    ];
  });
}
