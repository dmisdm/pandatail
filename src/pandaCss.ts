import type { LayerStyles, RecipeConfig, SlotRecipeConfig, SystemStyleObject } from "@pandacss/dev";
import type { AtRule, ChildNode, Declaration } from "postcss";
import type { Diagnostic } from "@pandacss/compiler-shared";
import { resolve } from "node:path";

export const compositions = {
  "text-style": "textStyles",
  "layer-style": "layerStyles",
  "animation-style": "animationStyles",
} as const;

export type PandaKind = keyof typeof compositions | "recipe" | "config";
type CompositionKind = (typeof compositions)[keyof typeof compositions];

export const compositionProps = {
  textStyle: "textStyles",
  layerStyle: "layerStyles",
  animationStyle: "animationStyles",
} as const satisfies Record<string, CompositionKind>;
export const styleAtRules = ["media", "supports", "container", "starting-style"];

type Composition = { value: SystemStyleObject; description?: string };
type CompositionTree = LayerStyles;
type StyleObject = { [key: string]: string | StyleObject };
type ExpandApply = (rule: AtRule) => readonly ChildNode[];

export interface PandaCss {
  theme: Partial<Record<CompositionKind, CompositionTree>> & {
    recipes?: Record<string, RecipeConfig>;
    slotRecipes?: Record<string, SlotRecipeConfig>;
  };
  /** The last config in merge order. */
  configFile?: string;
  /** Distinct config paths in stylesheet traversal order, from lowest to highest priority. */
  configFiles?: string[];
  references: PandaCssReference[];
  declarations?: PandaCssDeclaration[];
  applies?: PandaCssDeclaration[];
}

type PandaCssDeclaration = Pick<Diagnostic, "file" | "location"> & {
  name: string;
};

type PandaCssReference = PandaCssDeclaration & {
  category: CompositionKind | "tokens";
};

export function readPandaRule(
  rule: AtRule,
  base: string,
  out: PandaCss,
  file?: string,
  expandApply?: ExpandApply,
) {
  if (rule.parent?.type !== "root") throw rule.error("@panda must be at the top level");
  const params = rule.params.trim();
  const [kind, ...args] = params.split(/\s+/);
  if (kind === "config") {
    const path = quoted(params.slice(kind.length).trim());
    if (rule.nodes || !path?.endsWith(".json")) {
      throw rule.error('Expected @panda config "./panda.json";');
    }
    const configFile = resolve(base, path);
    const configFiles = (out.configFiles ??= []);
    if (!configFiles.includes(configFile)) {
      configFiles.push(configFile);
      out.configFile = configFile;
    }
    return;
  }

  const name = args[0];
  if (!name || args.length !== 1 || !rule.nodes) {
    throw rule.error("Expected @panda <kind> <name> { … }");
  }
  const { description, body } = readBody(rule.nodes);
  if (kind === "recipe") {
    if (!isName(name) || !/^[a-z_]/i.test(name)) throw rule.error(`Invalid recipe name: ${name}`);
    if (body.some((node) => node.type === "atrule" && node.name === "slot")) {
      const slots = new Set<string>();
      const recipe = readRecipe(name, body, description, (nodes, option) =>
        readSlots(nodes, slots, option, expandApply),
      );
      (out.theme.slotRecipes ??= {})[name] = { ...recipe, slots: [...slots] };
    } else {
      (out.theme.recipes ??= {})[name] = readRecipe(name, body, description, (nodes) =>
        readStyles(nodes, expandApply),
      );
    }
    if (!expandApply) collectStyleSites(rule, out, file);
    return;
  }
  if (!kind || !Object.hasOwn(compositions, kind)) {
    throw rule.error(`Unknown @panda kind: ${kind}`, { word: kind });
  }
  const category = compositions[kind as keyof typeof compositions];
  const path = name.split(".");
  if (path.some((part) => !isName(part) || part === "value")) {
    throw rule.error(`Invalid ${kind} name: ${name}`);
  }
  setComposition(
    (out.theme[category] ??= {}),
    path,
    { value: readStyles(body, expandApply), description },
    rule,
  );
  if (!expandApply) collectStyleSites(rule, out, file);
}

function setComposition(tree: CompositionTree, path: string[], style: Composition, rule: AtRule) {
  let group = tree;
  for (const key of path.slice(0, -1)) {
    const entry = own(group, key);
    if (entry && Object.hasOwn(entry, "value")) throw collision(rule);
    group = group[key] = (entry as CompositionTree | undefined) ?? {};
  }
  const leaf = path.at(-1)!;
  const existing = own(group, leaf);
  if (existing && !Object.hasOwn(existing, "value")) throw collision(rule);
  group[leaf] = style;
}

function collision(rule: AtRule) {
  return rule.error(
    `@panda ${rule.params}: a style cannot also be a group; use a .DEFAULT style for the group`,
  );
}

function readBody(nodes: ChildNode[]) {
  let description: string | undefined;
  const body = nodes.filter((node) => {
    if (node.type !== "atrule" || node.name !== "description") return true;
    if (description !== undefined)
      throw node.error("Only one @description is allowed per @panda block");
    description = quoted(node.params);
    if (node.nodes || description === undefined) throw node.error('Expected @description "…";');
    return false;
  });
  return { description, body };
}

function readRecipe<T>(
  className: string,
  nodes: ChildNode[],
  description: string | undefined,
  read: (nodes: ChildNode[], option: boolean) => T,
) {
  const variants: Record<string, Record<string, ChildNode[]>> = {};
  const defaults = new Map<string, Declaration>();
  const base: ChildNode[] = [];
  for (const node of nodes) {
    if (node.type === "atrule" && node.name === "option") {
      const [axis, value, ...rest] = node.params.trim().split(/\s+/);
      if (!axis || !value || rest.length || !isName(axis) || !isName(value) || !node.nodes) {
        throw node.error("Expected @option <axis> <value> { … }");
      }
      const options = own(variants, axis) ?? (variants[axis] = {});
      if (Object.hasOwn(options, value))
        throw node.error(`Duplicate recipe option: ${axis} ${value}`);
      options[value] = node.nodes;
    } else if (node.type === "atrule" && node.name === "defaults") {
      if (node.params || !node.nodes) throw node.error("Expected @defaults { axis: value; }");
      for (const decl of node.nodes) {
        if (decl.type === "comment") continue;
        if (decl.type !== "decl" || !isName(decl.prop) || !isName(decl.value) || decl.important) {
          throw decl.error("Expected a recipe axis and value in @defaults");
        }
        if (defaults.has(decl.prop)) throw decl.error(`Duplicate recipe default: ${decl.prop}`);
        defaults.set(decl.prop, decl);
      }
    } else {
      base.push(node);
    }
  }
  for (const [axis, decl] of defaults) {
    const options = own(variants, axis);
    if (!options || !Object.hasOwn(options, decl.value)) {
      const expected = options ? ` Expected one of: ${Object.keys(options).join(", ")}.` : "";
      const index = valueStart(decl);
      throw decl.error(`Recipe ${className} has no option ${axis} ${decl.value}.${expected}`, {
        index,
        endIndex: index + decl.value.length,
      });
    }
  }
  const baseStyles = read(base, false);
  return {
    className,
    base: baseStyles,
    ...(description === undefined ? {} : { description }),
    ...(Object.keys(variants).length === 0
      ? {}
      : {
          variants: Object.fromEntries(
            Object.entries(variants).map(([axis, options]) => [
              axis,
              Object.fromEntries(
                Object.entries(options).map(([value, nodes]) => [value, read(nodes, true)]),
              ),
            ]),
          ),
        }),
    ...(defaults.size === 0
      ? {}
      : {
          defaultVariants: Object.fromEntries(
            [...defaults].map(([axis, decl]) => [axis, decl.value]),
          ),
        }),
  };
}

function readSlots(
  nodes: ChildNode[],
  slots: Set<string>,
  option: boolean,
  expandApply?: ExpandApply,
): Record<string, SystemStyleObject> {
  const styles: Record<string, SystemStyleObject> = {};
  for (const node of nodes) {
    if (node.type === "comment") continue;
    if (node.type !== "atrule" || node.name !== "slot" || !isName(node.params) || !node.nodes) {
      throw node.error("Expected @slot <name> { … } inside the slot recipe or its option");
    }
    const name = node.params;
    if (Object.hasOwn(styles, name)) throw node.error(`Duplicate recipe slot: ${name}`);
    if (!option) slots.add(name);
    else if (!slots.has(name)) throw node.error(`Unknown recipe slot: ${name}`);
    styles[name] = readStyles(node.nodes, expandApply);
  }
  return styles;
}

function readStyles(nodes: ChildNode[], expandApply?: ExpandApply): SystemStyleObject {
  const styles: StyleObject = Object.create(null);
  fillStyles(nodes, styles, expandApply);
  return styles as SystemStyleObject;
}

function fillStyles(nodes: readonly ChildNode[], styles: StyleObject, expandApply?: ExpandApply) {
  for (const node of nodes) {
    if (node.type === "comment") continue;
    if (node.type === "decl") {
      const prop = styleProp(node.prop);
      const previous = styles[prop];
      if (!node.important && typeof previous === "string" && previous.endsWith(" !important"))
        continue;
      styles[prop] = node.value + (node.important ? " !important" : "");
      continue;
    }
    if (node.type === "atrule" && node.name === "apply") {
      const candidates = applyCandidates(node);
      if (node.nodes || !candidates.length)
        throw node.error("Expected @apply <utilities>; with no block");
      if (candidates.some(({ name }) => name.startsWith("--")))
        throw node.error("@apply in @panda accepts Tailwind utilities, not mixins");
      if (expandApply) fillStyles(expandApply(node), styles);
      continue;
    }
    let key: string;
    if (node.type === "rule") {
      // CSS nesting can omit the parent selector; Panda needs it explicitly.
      key = node.selectors
        .map((selector) => (selector.includes("&") ? selector : `& ${selector}`))
        .join(", ");
    } else if (node.type === "atrule" && node.nodes && styleAtRules.includes(node.name)) {
      key = `@${node.name} ${node.params}`.trimEnd();
    } else {
      throw node.error(`Unsupported in @panda styles: @${node.name}`);
    }
    const previous = styles[key];
    const nested: StyleObject = typeof previous === "object" ? previous : Object.create(null);
    fillStyles(node.nodes ?? [], nested, expandApply);
    styles[key] = nested;
  }
}

function collectStyleSites(rule: AtRule, out: PandaCss, file?: string) {
  rule.walk((node) => {
    if (node.type === "atrule" && node.name === "apply") {
      for (const { name, index, endIndex } of applyCandidates(node)) {
        (out.applies ??= []).push(styleSite(node, file, name, index, endIndex));
      }
      return;
    }
    if (node.type !== "decl") return;
    const decl = node;
    if (decl.parent?.type === "atrule" && decl.parent.name === "defaults") return;
    const prop = styleProp(decl.prop);
    const start = valueStart(decl);
    const raw = decl.raws.value?.raw ?? decl.value;
    (out.declarations ??= []).push(styleSite(decl, file, decl.prop, 0));
    const add = (category: PandaCssReference["category"], name: string, index: number) => {
      out.references.push({ category, ...styleSite(decl, file, name, index) });
    };
    if (Object.hasOwn(compositionProps, prop)) {
      add(compositionProps[prop as keyof typeof compositionProps], decl.value, start);
      return;
    }
    // Check explicit, no-fallback token() references, not CSS literals, var(), or text inside strings.
    for (const match of raw.matchAll(
      /\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|(?<![\w-])token\(\s*([\w.-]+)\s*\)/g,
    )) {
      const name = match[1];
      if (name) add("tokens", name, start + match.index + match[0].indexOf(name, "token(".length));
    }
  });
}

function styleSite(
  node: AtRule | Declaration,
  file: string | undefined,
  name: string,
  index: number,
  endIndex = index + name.length,
): PandaCssDeclaration {
  const { start, end } = node.rangeBy({ index, endIndex });
  return {
    name,
    file,
    location: {
      start: { line: start.line, column: start.column },
      end: { line: end.line, column: end.column },
    },
  };
}

/** @apply candidates with PostCSS offsets relative to the start of the rule. */
export function applyCandidates(rule: AtRule) {
  const params = rule.raws.params?.raw ?? rule.params;
  const offset = 1 + rule.name.length + (rule.raws.afterName?.length ?? 0);
  return splitApplyCandidates(params).map(({ name, start, end }) => ({
    name,
    index: offset + start,
    endIndex: offset + end,
  }));
}

/** Split raw @apply parameters with half-open UTF-16 offsets into those parameters. */
export function splitApplyCandidates(params: string) {
  const candidates: { name: string; start: number; end: number }[] = [];
  let candidate: (typeof candidates)[number] | undefined;
  let quote: string | undefined;
  let escaped = false;
  // Tailwind splits on whitespace after removing comments. Comment markers
  // inside strings are literal, but whitespace still splits the list there.
  for (let i = 0; i < params.length; i++) {
    const char = params[i]!;
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "/" && params[i + 1] === "*") {
      const close = params.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 1;
      continue;
    }

    if (/\s/.test(char)) candidate = undefined;
    else if (candidate) {
      candidate.name += char;
      candidate.end = i + 1;
    } else {
      candidate = { name: char, start: i, end: i + 1 };
      candidates.push(candidate);
    }
  }
  return candidates;
}

/** The part of a candidate after its prefix and variants. */
export function utilityBaseOffset(candidate: string) {
  let base = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < candidate.length; i++) {
    const c = candidate[i];
    if (c === "\\") i++;
    else if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && depth === 0) base = i + 1;
  }
  return base;
}

function valueStart(decl: Declaration) {
  return decl.prop.length + (decl.raws.between?.length ?? 1);
}

export function styleProp(prop: string) {
  if (prop.startsWith("--")) return prop;
  return prop
    .replace(/^-ms-/, "ms-")
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function isName(name: string) {
  return /^[\w-]+$/.test(name) && !["__proto__", "constructor", "prototype"].includes(name);
}

function own<T>(obj: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function quoted(value: string) {
  const match = /^(?:"([^"]*)"|'([^']*)')$/.exec(value);
  return match?.[1] ?? match?.[2];
}
