import type {
  LayerStyles,
  RecipeConfig,
  SystemStyleObject,
} from "@pandacss/dev";
import type { AtRule, ChildNode, Declaration } from "postcss";
import type { Diagnostic } from "@pandacss/compiler-shared";
import { resolve } from "node:path";

const compositions = {
  "text-style": "textStyles",
  "layer-style": "layerStyles",
  "animation-style": "animationStyles",
} as const;

export type PandaKind = keyof typeof compositions | "recipe" | "config";
type CompositionKind = (typeof compositions)[keyof typeof compositions];

const compositionProps = {
  textStyle: "textStyles",
  layerStyle: "layerStyles",
  animationStyle: "animationStyles",
} as const satisfies Record<string, CompositionKind>;
type Composition = { value: SystemStyleObject; description?: string };
type CompositionTree = LayerStyles;
type StyleObject = { [key: string]: string | StyleObject };

export interface PandaCss {
  theme: Partial<Record<CompositionKind, CompositionTree>> & {
    recipes?: Record<string, RecipeConfig>;
  };
  configFile?: string;
  references: PandaCssReference[];
}

type PandaCssReference = Pick<Diagnostic, "file" | "location"> & {
  category: CompositionKind | "tokens";
  name: string;
};

export function readPandaRule(
  rule: AtRule,
  base: string,
  out: PandaCss,
  file?: string,
) {
  if (rule.parent?.type !== "root")
    throw rule.error("@panda must be at the top level");
  const params = rule.params.trim();
  const [kind, ...args] = params.split(/\s+/);
  if (kind === "config") {
    const path = quoted(params.slice(kind.length).trim());
    if (rule.nodes || !path?.endsWith(".json")) {
      throw rule.error('Expected @panda config "./panda.json";');
    }
    const file = resolve(base, path);
    if (out.configFile && out.configFile !== file) {
      throw rule.error(
        `Only one @panda config file is supported (already using ${out.configFile})`,
      );
    }
    out.configFile = file;
    return;
  }

  const name = args[0];
  if (!name || args.length !== 1 || !rule.nodes) {
    throw rule.error("Expected @panda <kind> <name> { … }");
  }
  const { description, body } = readBody(rule.nodes);
  if (kind === "recipe") {
    if (!isName(name) || !/^[a-z_]/i.test(name))
      throw rule.error(`Invalid recipe name: ${name}`);
    (out.theme.recipes ??= {})[name] = readRecipe(name, body, description);
    collectReferences(rule, out.references, file);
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
    { value: readStyles(body), description },
    rule,
  );
  collectReferences(rule, out.references, file);
}

function setComposition(
  tree: CompositionTree,
  path: string[],
  style: Composition,
  rule: AtRule,
) {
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
    if (node.nodes || description === undefined)
      throw node.error('Expected @description "…";');
    return false;
  });
  return { description, body };
}

function readRecipe(
  className: string,
  nodes: ChildNode[],
  description?: string,
): RecipeConfig {
  const variants: NonNullable<RecipeConfig["variants"]> = {};
  const defaults = new Map<string, Declaration>();
  const base: ChildNode[] = [];
  for (const node of nodes) {
    if (node.type === "atrule" && node.name === "option") {
      const [axis, value, ...rest] = node.params.trim().split(/\s+/);
      if (
        !axis ||
        !value ||
        rest.length ||
        !isName(axis) ||
        !isName(value) ||
        !node.nodes
      ) {
        throw node.error("Expected @option <axis> <value> { … }");
      }
      const options = own(variants, axis) ?? (variants[axis] = {});
      if (Object.hasOwn(options, value))
        throw node.error(`Duplicate recipe option: ${axis} ${value}`);
      options[value] = readStyles(node.nodes);
    } else if (node.type === "atrule" && node.name === "defaults") {
      if (node.params || !node.nodes)
        throw node.error("Expected @defaults { axis: value; }");
      for (const decl of node.nodes) {
        if (decl.type === "comment") continue;
        if (
          decl.type !== "decl" ||
          !isName(decl.prop) ||
          !isName(decl.value) ||
          decl.important
        ) {
          throw decl.error("Expected a recipe axis and value in @defaults");
        }
        if (defaults.has(decl.prop))
          throw decl.error(`Duplicate recipe default: ${decl.prop}`);
        defaults.set(decl.prop, decl);
      }
    } else {
      base.push(node);
    }
  }
  for (const [axis, decl] of defaults) {
    const options = own(variants, axis);
    if (!options || !Object.hasOwn(options, decl.value)) {
      const expected = options
        ? ` Expected one of: ${Object.keys(options).join(", ")}.`
        : "";
      const index = valueStart(decl);
      throw decl.error(
        `Recipe ${className} has no option ${axis} ${decl.value}.${expected}`,
        {
          index,
          endIndex: index + decl.value.length,
        },
      );
    }
  }
  return {
    className,
    base: readStyles(base),
    ...(description === undefined ? {} : { description }),
    ...(Object.keys(variants).length === 0 ? {} : { variants }),
    ...(defaults.size === 0
      ? {}
      : {
          defaultVariants: Object.fromEntries(
            [...defaults].map(([axis, decl]) => [axis, decl.value]),
          ),
        }),
  };
}

function readStyles(nodes: ChildNode[]): SystemStyleObject {
  const styles: StyleObject = Object.create(null);
  fillStyles(nodes, styles);
  return styles as SystemStyleObject;
}

function fillStyles(nodes: ChildNode[], styles: StyleObject) {
  for (const node of nodes) {
    if (node.type === "comment") continue;
    if (node.type === "decl") {
      styles[styleProp(node.prop)] =
        node.value + (node.important ? " !important" : "");
      continue;
    }
    let key: string;
    if (node.type === "rule") {
      // CSS nesting can omit the parent selector; Panda needs it explicitly.
      key = node.selectors
        .map((selector) =>
          selector.includes("&") ? selector : `& ${selector}`,
        )
        .join(", ");
    } else if (
      node.type === "atrule" &&
      node.nodes &&
      /^(media|supports|container|starting-style)$/.test(node.name)
    ) {
      key = `@${node.name} ${node.params}`.trimEnd();
    } else {
      throw node.error(`Unsupported in @panda styles: @${node.name}`);
    }
    const previous = styles[key];
    const nested: StyleObject =
      typeof previous === "object" ? previous : Object.create(null);
    fillStyles(node.nodes ?? [], nested);
    styles[key] = nested;
  }
}

function collectReferences(
  rule: AtRule,
  references: PandaCssReference[],
  file?: string,
) {
  rule.walkDecls((decl) => {
    if (decl.parent?.type === "atrule" && decl.parent.name === "defaults")
      return;
    const prop = styleProp(decl.prop);
    const start = valueStart(decl);
    const raw = decl.raws.value?.raw ?? decl.value;
    const add = (
      category: PandaCssReference["category"],
      name: string,
      index: number,
    ) => {
      const range = decl.rangeBy({ index, endIndex: index + name.length });
      const { line, column } = range.start;
      references.push({
        category,
        name,
        file,
        location: {
          start: { line, column },
          end: { line: range.end.line, column: range.end.column },
        },
      });
    };
    if (Object.hasOwn(compositionProps, prop)) {
      add(
        compositionProps[prop as keyof typeof compositionProps],
        decl.value,
        start,
      );
      return;
    }
    // Check explicit, no-fallback token() references, not CSS literals, var(), or text inside strings.
    for (const match of raw.matchAll(
      /\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|(?<![\w-])token\(\s*([\w.-]+)\s*\)/g,
    )) {
      const name = match[1];
      if (name)
        add(
          "tokens",
          name,
          start + match.index + match[0].indexOf(name, "token(".length),
        );
    }
  });
}

function valueStart(decl: Declaration) {
  return decl.prop.length + (decl.raws.between?.length ?? 1);
}

function styleProp(prop: string) {
  if (prop.startsWith("--")) return prop;
  return prop
    .replace(/^-ms-/, "ms-")
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function isName(name: string) {
  return (
    /^[\w-]+$/.test(name) &&
    !["__proto__", "constructor", "prototype"].includes(name)
  );
}

function own<T>(obj: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function quoted(value: string) {
  const match = /^(?:"([^"]*)"|'([^']*)')$/.exec(value);
  return match?.[1] ?? match?.[2];
}
