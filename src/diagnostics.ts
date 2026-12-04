import type { Diagnostic } from "@pandacss/compiler-shared";
import type { CssSyntaxError } from "postcss";

export class PandatailDiagnosticError extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(diagnostics.filter((issue) => issue.severity === "error").map(formatCheckDiagnostic).join("\n"));
  }
}

export function formatCheckDiagnostic(issue: Diagnostic): string {
  const start = issue.location?.start;
  const where = issue.file ? `${issue.file}${start ? `:${start.line}:${start.column}` : ""}: ` : "";
  return `${where}${issue.severity} [${issue.code}] ${issue.message}`;
}

export function cssIssue(
  error: CssSyntaxError,
  code: string,
  file?: string,
  severity: Diagnostic["severity"] = "error",
): Diagnostic {
  // Use the authored buffer positions, even if it contains a source map.
  const { line, column, endLine, endColumn } = error.input ?? error;
  return {
    code,
    severity,
    message: error.reason,
    file: file ?? error.file,
    ...(line && column ? {
      location: {
        start: { line, column },
        end: { line: endLine ?? line, column: endColumn ?? column + 1 },
      },
    } : {}),
  };
}
