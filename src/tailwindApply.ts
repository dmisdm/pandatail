import type { Diagnostic } from "@pandacss/compiler-shared";
import { randomUUID } from "node:crypto";
import postcss, { type AtRule, type ChildNode } from "postcss";
import { cssIssue, PandatailDiagnosticError } from "./diagnostics";
import type { TailwindDesignSystem } from "./extract";
import {
  applyCandidates,
  readPandaRule,
  styleAtRules,
  type PandaCss,
} from "./pandaCss";
import type { PandaRuleSite } from "./scanCss";

type TailwindNode = ReturnType<
  TailwindDesignSystem["compileAstNodes"]
>[number]["node"];
export type TailwindGlobalVars = Record<
  string,
  { syntax: string; inherits: boolean; initialValue?: string }
>;

/** Probe whole apply lists so Tailwind itself handles their sorting and expansion. */
export function pandaApplyProbes(rules: PandaRuleSite[]) {
  const sites: { rule: AtRule; file?: string; text: string }[] = [];
  for (const { rule, file } of rules) {
    rule.walkAtRules("apply", (apply) => {
      sites.push({ rule: apply, file, text: apply.toString() });
    });
  }
  if (!sites.length) return;

  // Private utilities are visible only to this design-system load. In contrast
  // to compiled CSS, they expose raw declarations and helpers even for @reference.
  const namespace = `pandatail-apply-${randomUUID()}`;
  const probes = new Map<string, string>();
  for (const { text } of sites) {
    if (!probes.has(text)) probes.set(text, `${namespace}-${probes.size}`);
  }
  // Terminate a trailing at-rule before appending the probes (PostCSS accepts
  // a final statement without its semicolon).
  const css =
    "\n;" +
    Array.from(
      probes,
      ([text, name]) => `\n@utility ${name} { ${text}; }`,
    ).join("");

  return {
    css,
    loadError(error: unknown) {
      if (!(error instanceof Error)) return error;
      const candidate =
        /^(?:Cannot apply (?:unknown |unprefixed )?utility class|You cannot `@apply` the):? `([^`]+)`/.exec(
          error.message,
        )?.[1];
      if (!candidate) return error;
      for (const { rule, file } of sites) {
        const range = applyCandidates(rule).find(
          ({ name }) => name === candidate,
        );
        if (range) {
          return new PandatailDiagnosticError([
            cssIssue(rule.error(error.message, range), "panda-apply", file),
          ]);
        }
      }
      return error;
    },
    expand(ds: TailwindDesignSystem) {
      const globalVars: TailwindGlobalVars = {};
      const styles = new Map<AtRule, ChildNode[]>();
      const resolved = new Map<string, ChildNode[]>();
      const diagnostics: Diagnostic[] = [];
      for (const { rule, file, text } of sites) {
        try {
          let nodes = resolved.get(text);
          if (!nodes) {
            const name = probes.get(text)!;
            const utility = ds.theme.prefix
              ? `${ds.theme.prefix}:${name}`
              : name;
            // Flag 0 matches native @apply: respect a candidate's ! modifier,
            // not the stylesheet-wide important option for generated classes.
            const compiled = ds
              .parseCandidate(utility)
              .flatMap((candidate) => ds.compileAstNodes(candidate, 0));
            if (compiled.length !== 1 || compiled[0]?.node.kind !== "rule")
              throw new Error("Tailwind did not produce a style block");
            nodes = styleNodes(compiled[0].node.nodes, globalVars);
            resolved.set(text, nodes);
          }
          styles.set(rule, nodes);
        } catch (error) {
          const message = `Cannot represent Tailwind @apply ${rule.params} in @panda: ${(error as Error).message}`;
          diagnostics.push(cssIssue(rule.error(message), "panda-apply", file));
        }
      }
      if (diagnostics.length) throw new PandatailDiagnosticError(diagnostics);

      // Replay the validated definitions in source order without replacing the
      // authored AST or changing the checker's declaration and reference ranges.
      const panda: PandaCss = { theme: {}, references: [] };
      for (const { rule, base, file } of rules) {
        readPandaRule(rule, base, panda, file, (apply) => styles.get(apply)!);
      }
      return { theme: panda.theme, globalVars };
    },
  };
}

function styleNodes(
  nodes: TailwindNode[],
  globalVars: TailwindGlobalVars,
): ChildNode[] {
  const styles: ChildNode[] = [];
  for (const node of nodes) {
    switch (node.kind) {
      case "comment":
        break;
      case "declaration":
        if (node.value != null && node.property !== "--tw-sort") {
          styles.push(
            postcss.decl({
              prop: node.property,
              value: node.value,
              important: node.important,
            }),
          );
        }
        break;
      case "rule":
        styles.push(
          postcss.rule({
            selector: node.selector,
            nodes: styleNodes(node.nodes, globalVars),
          }),
        );
        break;
      case "at-rule": {
        const name = node.name.slice(1);
        if (!styleAtRules.includes(name))
          throw new Error(
            `generated ${node.name} is not supported in a Panda style`,
          );
        styles.push(
          postcss.atRule({
            name,
            params: node.params,
            nodes: styleNodes(node.nodes, globalVars),
          }),
        );
        break;
      }
      case "at-root":
        for (const helper of node.nodes) registerProperty(helper, globalVars);
        break;
      default:
        throw new Error(
          `generated ${node.kind} nodes are not supported in a Panda style`,
        );
    }
  }
  return styles;
}

function registerProperty(node: TailwindNode, globalVars: TailwindGlobalVars) {
  if (
    node.kind !== "at-rule" ||
    node.name !== "@property" ||
    !/^--[\w-]+$/.test(node.params)
  ) {
    const name = node.kind === "at-rule" ? node.name : node.kind;
    throw new Error(`generated global ${name} cannot be emitted by Panda`);
  }
  const name = node.params;
  const invalid = () =>
    new Error(`generated @property ${name} cannot be emitted by Panda`);
  const fields = new Map<string, string>();
  for (const decl of node.nodes) {
    if (decl.kind === "comment") continue;
    if (
      decl.kind !== "declaration" ||
      decl.value === undefined ||
      decl.important ||
      !["syntax", "inherits", "initial-value"].includes(decl.property) ||
      fields.has(decl.property)
    )
      throw invalid();
    fields.set(decl.property, decl.value);
  }
  const syntax = /^(?:"([^"\\]+)"|'([^'\\]+)')$/.exec(
    fields.get("syntax") ?? "",
  );
  const inherits = fields.get("inherits");
  const initialValue = fields.get("initial-value");
  if (!syntax || (inherits !== "false" && inherits !== "true")) throw invalid();
  const definition = {
    syntax: (syntax[1] ?? syntax[2])!,
    inherits: inherits === "true",
    initialValue,
  };
  const previous = globalVars[name];
  if (
    previous &&
    (previous.syntax !== definition.syntax ||
      previous.inherits !== definition.inherits ||
      previous.initialValue !== definition.initialValue)
  )
    throw new Error(`conflicting generated @property definitions for ${name}`);
  globalVars[name] = definition;
}
