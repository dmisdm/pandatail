import postcss, { type AtRule, type Root, type Rule } from "postcss";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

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
  /** Things we saw but could not translate. */
  warnings: string[];
  /** Local files that were read (entry + relative `@import`s), for watching. */
  files: string[];
}

export interface ScanCssOptions {
  css: string;
  /** Directory relative paths resolve against. */
  base: string;
  /** Path of the entry file, if there is one. */
  file?: string;
}

/**
 * Walk the entry CSS and any *relative* `@import`s (bare specifiers such as
 * `tailwindcss` are skipped: they carry no project-specific `@source`s or
 * variants).
 */
export function scanCss(
  opts: ScanCssOptions,
  rootVariables?: Map<string, string>,
): CssScan {
  const out: CssScan = {
    sources: [],
    excludes: [],
    conditions: {},
    warnings: [],
    files: opts.file ? [opts.file] : [],
  };
  walk(
    opts.css,
    opts.base,
    out,
    new Set(opts.file ? [opts.file] : []),
    rootVariables,
  );
  return out;
}

function walk(
  css: string,
  base: string,
  out: CssScan,
  seen: Set<string>,
  rootVariables?: Map<string, string>,
) {
  let root: Root;
  try {
    root = postcss.parse(css);
  } catch (e) {
    out.warnings.push(`could not parse CSS in ${base}: ${(e as Error).message}`);
    return;
  }
  root.walk((rule) => {
    if (rule.type === "rule" && rootVariables)
      collectRootVariables(rule, rootVariables);
    if (rule.type !== "atrule") return;
    switch (rule.name) {
      case "import": {
        const id = quoted(rule.params) ?? urlTarget(rule.params);
        if (!id || !id.startsWith(".")) return;
        const path = resolve(base, id);
        if (seen.has(path) || !existsSync(path)) return;
        seen.add(path);
        out.files.push(path);
        walk(
          readFileSync(path, "utf8"),
          dirname(path),
          out,
          seen,
          rootVariables,
        );
        return;
      }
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
    out.warnings.push(`@source ${params}: inline sources have no Panda equivalent`);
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
    else out.warnings.push(`@custom-variant ${name}: unrecognised form`);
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
  out.warnings.push(`@custom-variant ${name}: block form is too complex to map to a Panda condition`);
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

function urlTarget(params: string): string | null {
  return /^\s*url\(\s*["']?([^"')]+)["']?\s*\)/.exec(params)?.[1] ?? null;
}
