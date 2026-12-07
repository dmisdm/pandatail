import type { Diagnostic } from "@pandacss/compiler-shared";
import postcss, {
  CssSyntaxError,
  type AtRule,
  type Root,
  type Rule,
} from "postcss";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cssImportTarget, resolveCssImport } from "./cssImports";
import { cssIssue, PandatailDiagnosticError } from "./diagnostics";
import { readPandaRule, type PandaCss } from "./pandaCss";

/**
 * What a Tailwind entry stylesheet says about the project, beyond `@theme`:
 * where to look for class usage (`@source`) and the custom variants
 * (`@custom-variant`) that Panda should expose as conditions.
 */
export interface CssScan {
  /** Absolute paths / globs from `@source "…"`. */
  sources: string[];
  /** Absolute paths / globs from `@source not "…"`. */
  excludes: string[];
  /** `@custom-variant` rules, mapped to Panda condition values. */
  conditions: Record<string, string>;
  /** Panda-specific definitions and JSON config paths from `@panda`. */
  panda?: PandaCss;
  /** Things we saw but could not translate. */
  warnings: string[];
  /** Structured CSS and Pandatail diagnostics. */
  diagnostics: Diagnostic[];
  /** Local stylesheets that were read, for watching. */
  files: string[];
}

export interface ScanCssOptions {
  css: string;
  /** Directory relative paths resolve against. */
  base: string;
  /** Path of the entry file, if there is one. */
  file?: string;
  /** Return diagnostics even if the stylesheet is invalid. */
  recover?: boolean;
  /** Set false to validate only the supplied buffer without reading dependencies. */
  followImports?: boolean;
}

export interface PandaRuleSite {
  rule: AtRule;
  base: string;
  file?: string;
}

type RecordPandaRule = (site: PandaRuleSite) => void;

/** Walk the entry CSS and its local and package `@import`s and `@reference`s. */
export function scanCss(
  opts: ScanCssOptions,
  rootVariables?: Map<string, string>,
  recordPandaRule?: RecordPandaRule,
): CssScan {
  const out: CssScan = {
    sources: [],
    excludes: [],
    conditions: {},
    warnings: [],
    diagnostics: [],
    files: opts.file ? [opts.file] : [],
  };
  const seen = new Map(opts.file ? [[opts.file, true]] : []);
  if (opts.file && opts.followImports !== false) {
    try {
      seen.set(realpathSync(opts.file), true);
    } catch {
      // The supplied entry buffer doesn't have to exist on disk.
    }
  }
  walk(opts, out, seen, rootVariables, recordPandaRule);
  if (
    !opts.recover &&
    out.diagnostics.some((issue) => issue.severity === "error")
  ) {
    throw new PandatailDiagnosticError(out.diagnostics);
  }
  return out;
}

function walk(
  { css, base, file, followImports }: ScanCssOptions,
  out: CssScan,
  seen: Map<string, boolean>,
  rootVariables?: Map<string, string>,
  recordPandaRule?: RecordPandaRule,
  inReference = false,
) {
  let root: Root;
  try {
    root = postcss.parse(css, { from: file, map: false });
  } catch (error) {
    if (!(error instanceof CssSyntaxError)) throw error;
    out.diagnostics.push(cssIssue(error, "css-syntax", file));
    return;
  }
  const inPandaFile =
    /\.panda\.css$/i.test(file ?? "") ||
    root.nodes.some((node) => node.type === "atrule" && node.name === "panda");
  root.walk((rule) => {
    if (rule.type === "rule" && rootVariables)
      collectRootVariables(rule, rootVariables);
    if (rule.type !== "atrule") return;
    switch (rule.name) {
      case "import":
      case "reference": {
        if (followImports === false) return;
        const target = cssImportTarget(rule.params);
        if (!target) return;
        const { id } = target;
        const path = resolveCssImport(id, base);
        if (!path) return;
        const reference = inReference || rule.name === "reference";
        const visited = seen.get(path);
        // A reference emits no CSS. Visit again if it's later imported as real CSS.
        if (visited === true || (reference && visited === false)) return;
        let content: string;
        try {
          content = readFileSync(path, "utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // The file may have changed after resolution.
          if (code === "ENOENT" || code === "EISDIR") return;
          const reason = `Cannot read @${rule.name} stylesheet ${id}: ${(error as Error).message}`;
          out.diagnostics.push(
            cssIssue(rule.error(reason, { word: id }), "css-import", file),
          );
          return;
        }
        seen.set(path, !reference);
        if (visited === undefined) out.files.push(path);
        walk(
          { css: content, base: dirname(path), file: path },
          out,
          seen,
          reference ? undefined : rootVariables,
          recordPandaRule,
          reference,
        );
        return;
      }
      case "panda":
        try {
          readPandaRule(
            rule,
            base,
            (out.panda ??= { theme: {}, references: [] }),
            file,
          );
          recordPandaRule?.({ rule, base, file });
        } catch (error) {
          if (!(error instanceof CssSyntaxError)) throw error;
          out.diagnostics.push(cssIssue(error, "panda-syntax", file));
        }
        return;
      case "option":
      case "defaults":
      case "compound":
      case "slot":
      case "description":
        if (inPandaFile && rule.parent?.type === "root") {
          const parent =
            rule.name === "description"
              ? "an @panda style or recipe"
              : "an @panda recipe";
          out.diagnostics.push(
            cssIssue(
              rule.error(`@${rule.name} must be inside ${parent}`),
              "panda-syntax",
              file,
            ),
          );
        }
        return;
      case "source":
        return handleSource(rule, base, out);
      case "custom-variant":
        return handleCustomVariant(rule, out);
    }
  });
}

function collectRootVariables(rule: Rule, variables: Map<string, string>) {
  // Studio has no application DOM. Only approximate its base values, not conditional overrides.
  let parent = rule.parent;
  while (parent?.type === "atrule" && parent.name === "layer")
    parent = parent.parent;
  if (parent?.type !== "root" || !rule.selectors.includes(":root")) return;
  for (const node of rule.nodes) {
    if (node.type === "decl" && node.prop.startsWith("--"))
      variables.set(node.prop, node.value);
  }
}

function handleSource(rule: AtRule, base: string, out: CssScan) {
  const params = rule.params.trim();
  if (params.startsWith("inline(") || params.startsWith("not inline(")) {
    warn(
      out,
      rule,
      "tailwind-source",
      `@source ${params}: inline sources have no Panda equivalent`,
    );
    return;
  }
  const isNot = /^not\s/.test(params);
  const target = quoted(isNot ? params.replace(/^not\s+/, "") : params);
  if (!target) return;
  (isNot ? out.excludes : out.sources).push(resolve(base, target));
}

function handleCustomVariant(rule: AtRule, out: CssScan) {
  const params = rule.params.trim();
  const name = /^([\w-]+)/.exec(params)?.[1];
  if (!name) return;

  // Shorthand: `@custom-variant dark (&:where(.dark, .dark *));`
  if (!rule.nodes) {
    const m = /^[\w-]+\s*\(([\s\S]+)\)$/.exec(params);
    if (m) out.conditions[name] = m[1]!.trim();
    else
      warn(
        out,
        rule,
        "tailwind-variant",
        `@custom-variant ${name}: unrecognised form`,
      );
    return;
  }

  // Block form with a single `@slot`: either `@media … { @slot; }` or
  // `&:hover { @slot; }`. Anything fancier has no 1:1 Panda condition.
  const body = rule.nodes.filter((n) => n.type !== "comment");
  const only = body.length === 1 ? body[0]! : undefined;
  if (only?.type === "atrule" && only.name !== "slot" && isSlotOnly(only)) {
    out.conditions[name] = `@${only.name} ${only.params}`.trim();
    return;
  }
  if (only?.type === "rule" && isSlotOnly(only)) {
    out.conditions[name] = only.selector;
    return;
  }
  warn(
    out,
    rule,
    "tailwind-variant",
    `@custom-variant ${name}: block form is too complex to map to a Panda condition`,
  );
}

function warn(out: CssScan, rule: AtRule, code: string, message: string) {
  out.warnings.push(message);
  out.diagnostics.push(
    cssIssue(rule.error(message), code, rule.source?.input.file, "warning"),
  );
}

function isSlotOnly(node: { nodes?: postcss.ChildNode[] }): boolean {
  const kids = (node.nodes ?? []).filter((n) => n.type !== "comment");
  return (
    kids.length === 1 &&
    kids[0]!.type === "atrule" &&
    (kids[0] as AtRule).name === "slot"
  );
}

function quoted(params: string): string | null {
  return /^\s*["']([^"']+)["']/.exec(params)?.[1] ?? null;
}
