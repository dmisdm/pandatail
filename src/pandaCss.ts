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
    setRecipe(out, name, readRecipe(name, body, description, expandApply));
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

function setRecipe(out: PandaCss, name: string, recipe: RecipeConfig | SlotRecipeConfig) {
  const { theme } = out;
  // A later definition replaces an earlier one of the same name, whatever its kind.
  if (theme.recipes) delete theme.recipes[name];
  if (theme.slotRecipes) delete theme.slotRecipes[name];
  if ("slots" in recipe) (theme.slotRecipes ??= {})[name] = recipe;
  else (theme.recipes ??= {})[name] = recipe;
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

type SlotStyles = Record<string, SystemStyleObject>;
type RecipeVariants = Record<string, Record<string, unknown>>;
type CompoundVariant = Record<string, unknown>;

function isSlot(node: ChildNode): node is AtRule {
  return node.type === "atrule" && node.name === "slot";
}

function readRecipe(
  className: string,
  nodes: ChildNode[],
  description?: string,
  expandApply?: ExpandApply,
): RecipeConfig | SlotRecipeConfig {
  const options: AtRule[] = [];
  const compounds: AtRule[] = [];
  const defaultsRules: AtRule[] = [];
  const base: ChildNode[] = [];
  for (const node of nodes) {
    if (node.type === "atrule" && node.name === "option") options.push(node);
    else if (node.type === "atrule" && node.name === "compound") compounds.push(node);
    else if (node.type === "atrule" && node.name === "defaults") defaultsRules.push(node);
    else base.push(node);
  }
  const slotted =
    base.some(isSlot) || [...options, ...compounds].some((node) => node.nodes?.some(isSlot));
  const slots = new Set<string>();
  const read = (body: ChildNode[], where: string) =>
    slotted ? readSlots(body, slots, where, expandApply) : readStyles(body, expandApply);

  const baseStyles = read(base, "a recipe");
  const variants: RecipeVariants = {};
  for (const node of options) {
    const [axis, value] = readOptionHead(node);
    const axisOptions = own(variants, axis) ?? (variants[axis] = {});
    if (Object.hasOwn(axisOptions, value))
      throw node.error(`Duplicate recipe option: ${axis} ${value}`);
    axisOptions[value] = read(node.nodes!, "an @option");
  }
  const compoundVariants = compounds.map((node) =>
    readCompound(className, node, variants, (body) => read(body, "a @compound")),
  );
  const defaults = readDefaults(className, defaultsRules, variants);
  const extras = {
    ...(description === undefined ? {} : { description }),
    ...(Object.keys(variants).length === 0 ? {} : { variants }),
    ...(Object.keys(defaults).length === 0 ? {} : { defaultVariants: defaults }),
    ...(compoundVariants.length === 0 ? {} : { compoundVariants }),
  };
  if (slotted) {
    return { className, slots: [...slots], base: baseStyles, ...extras } as SlotRecipeConfig;
  }
  return { className, base: baseStyles, ...extras } as RecipeConfig;
}

function readOptionHead(node: AtRule) {
  const [axis, value, ...rest] = node.params.trim().split(/\s+/);
  if (!axis || !value || rest.length || !isName(axis) || !isName(value) || !node.nodes) {
    throw node.error("Expected @option <axis> <value> { … }");
  }
  return [axis, value] as const;
}

function readDefaults(className: string, rules: AtRule[], variants: RecipeVariants) {
  const defaults = new Map<string, Declaration>();
  for (const node of rules) {
    if (node.params || !node.nodes) throw node.error("Expected @defaults { axis: value; }");
    for (const decl of node.nodes) {
      if (decl.type === "comment") continue;
      if (decl.type !== "decl" || !isName(decl.prop) || !isName(decl.value) || decl.important) {
        throw decl.error("Expected a recipe axis and value in @defaults");
      }
      if (defaults.has(decl.prop)) throw decl.error(`Duplicate recipe default: ${decl.prop}`);
      defaults.set(decl.prop, decl);
    }
  }
  for (const [axis, decl] of defaults) {
    const index = valueStart(decl);
    assertOption(className, variants, axis, decl.value, decl, index, index + decl.value.length);
  }
  return Object.fromEntries([...defaults].map(([axis, decl]) => [axis, decl.value]));
}

function assertOption(
  className: string,
  variants: RecipeVariants,
  axis: string,
  value: string,
  node: AtRule | Declaration,
  index: number,
  endIndex: number,
) {
  const options = own(variants, axis);
  if (options && Object.hasOwn(options, value)) return;
  const expected = options ? ` Expected one of: ${Object.keys(options).join(", ")}.` : "";
  throw node.error(`Recipe ${className} has no option ${axis} ${value}.${expected}`, {
    index,
    endIndex,
  });
}

function readCompound(
  className: string,
  node: AtRule,
  variants: RecipeVariants,
  readCss: (body: ChildNode[]) => unknown,
): CompoundVariant {
  if (!node.nodes) throw node.error("Expected @compound <axis>=<value> … { … }");
  const raw = node.raws.params?.raw ?? node.params;
  const offset = 1 + node.name.length + (node.raws.afterName?.length ?? 0);
  const pairs = splitApplyCandidates(raw);
  if (!pairs.length) throw node.error("Expected @compound <axis>=<value> … { … }");
  const match: CompoundVariant = {};
  for (const { name, start, end } of pairs) {
    const [axis, value, ...rest] = name.split("=");
    const index = offset + start;
    const range = { index, endIndex: offset + end };
    if (!axis || !value || rest.length || !isName(axis) || !isName(value)) {
      throw node.error(`Expected @compound <axis>=<value> pairs, got ${name}`, range);
    }
    if (Object.hasOwn(match, axis)) throw node.error(`Duplicate @compound axis: ${axis}`, range);
    const valueIndex = index + axis.length + 1;
    assertOption(className, variants, axis, value, node, valueIndex, valueIndex + value.length);
    // Panda's runtime compares compound values with ===, and passes booleans for true/false variants.
    match[axis] = value === "true" ? true : value === "false" ? false : value;
  }
  return { ...match, css: readCss(node.nodes) };
}

/** Read the @slot blocks of a slot recipe base, @option or @compound. */
function readSlots(
  nodes: ChildNode[],
  slots: Set<string>,
  where: string,
  expandApply?: ExpandApply,
): SlotStyles {
  const result: Record<string, StyleObject> = Object.create(null);
  for (const node of nodes) {
    if (node.type === "comment") continue;
    if (!isSlot(node)) {
      throw node.error(
        `Declarations in a slot recipe belong inside an @slot block (found in ${where})`,
      );
    }
    const name = node.params.trim();
    if (!name || !isName(name) || !node.nodes) throw node.error("Expected @slot <name> { … }");
    slots.add(name);
    fillStyles(node.nodes, (result[name] ??= Object.create(null) as StyleObject), expandApply);
  }
  return result as SlotStyles;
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
    } else if (node.type === "atrule" && node.name === "slot") {
      throw node.error(
        "@slot must be directly inside a @panda recipe, @option or @compound, and cannot be nested",
      );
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
