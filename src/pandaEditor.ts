import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CompletionItemKind,
  MarkupKind,
  type CompletionItem,
  type CompletionList,
  type Hover,
  type Location,
  type MarkupContent,
  type Position,
} from "vscode-languageserver/node.js";
import type { TextDocument } from "vscode-languageserver-textdocument";
import reference from "../docs/panda-css.md" with { type: "text" };
import { cssImportTarget, resolveCssImport } from "./cssImports";
import { cssAtRules, cssProperties, cssProperty } from "./cssProperties";
import { pandaPropertyCategory, type StyleEnvironment, type StyleReference } from "./editorSymbols";
import { compositions, splitApplyCandidates, styleAtRules, utilityBaseOffset } from "./pandaCss";

const docs = new Map<string, string>();
for (const section of reference.split(/^## /m).slice(1)) {
  const match = /^`([^`]+)`\r?\n([\s\S]*)/.exec(section);
  if (match) docs.set(match[1]!, match[2]!.trim());
}
const referenceUrl = "https://github.com/dmisdm/pandatail/blob/main/docs/panda-css.md";

function markup(value: string, format: MarkupKind): MarkupContent {
  return {
    kind: format,
    value: format === MarkupKind.Markdown ? value : value.replace(/^```[^\n]*\n?/gm, ""),
  };
}

function pandaHelp(name: string, format: MarkupKind) {
  const body = docs.get(name);
  if (!body) return;
  const link =
    format === MarkupKind.Markdown
      ? `[Full @panda reference](${referenceUrl})`
      : `Full @panda reference: ${referenceUrl}`;
  return markup(`${body}\n\n${link}`, format);
}

function cssHelp(description: string | MarkupContent | undefined, format: MarkupKind) {
  const value = typeof description === "string" ? description : description?.value;
  if (value) return markup(value, format);
}

export function rangeAt(document: TextDocument, start: number, end: number) {
  return { start: document.positionAt(start), end: document.positionAt(end) };
}

// Preserve UTF-16 offsets while hiding CSS comments, strings and escapes. An
// incomplete comment or string must not look like whitespace at the cursor.
function maskCss(css: string): string {
  return css.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S]?)*"?|'(?:[^'\\]|\\[\s\S]?)*'?|\\[\s\S]?/g,
    (token) => {
      const comment = token.startsWith("/*") && token.length >= 4 && token.endsWith("*/");
      return (comment ? " " : "\0").repeat(token.length);
    },
  );
}

export function hasPandaDirective(css: string): boolean {
  return css.includes("@panda") && /(?:^|[{};])\s*@panda(?=$|[\s();{}\[\]#/\0])/.test(maskCss(css));
}

const compositionNames = Object.keys(compositions);
const pandaKinds = [...compositionNames, "recipe", "config"];
const queries = styleAtRules.map((name) => `@${name}`);
const kindPrelude = /^\s*@panda\s+([\w-]*)$/;
const wordPrelude = /^\s*(@?[\w-]*)$/;

type Scope = "root" | "composition" | "recipe" | "variant" | "slot" | "style" | "other";

function styleScope(scope: Scope) {
  return scope !== "root" && scope !== "other";
}

function nestedScope(parent: Scope, prelude: string): Scope {
  const rule = /^\s*@([\w-]+)/.exec(prelude)?.[1];
  if (parent === "root" && rule === "panda") {
    const kind = /^\s*@panda\s+([\w-]+)/.exec(prelude)?.[1];
    if (kind === "recipe") return "recipe";
    if (kind && Object.hasOwn(compositions, kind)) return "composition";
  }
  if (styleScope(parent)) {
    if (!rule && !/^\s*--[\w-]+\s*:/.test(prelude)) return "style";
    if (rule && styleAtRules.includes(rule)) return "style";
    if (parent === "recipe" && (rule === "option" || rule === "compound")) return "variant";
    if ((parent === "recipe" || parent === "variant") && rule === "slot") return "slot";
  }
  return "other";
}

// Work on the prefix so completions still work with incomplete blocks or words.
function contextAt(css: string, offset: number, allowGroups = false) {
  const prefix = maskCss(css.slice(0, offset));
  const scopes: Scope[] = ["root"];
  const groups: string[] = [];
  let start = 0;
  for (const { 0: token, index } of prefix.matchAll(/[{}()[\];]/g)) {
    if (token === "(" || token === "[") groups.push(token === "(" ? ")" : "]");
    else if (token === groups.at(-1)) groups.pop();
    else if (!groups.length) {
      if (token === "{") {
        scopes.push(nestedScope(scopes.at(-1)!, prefix.slice(start, index)));
      } else if (token === "}") {
        if (scopes.length > 1) scopes.pop();
      } else if (token !== ";") continue;
      start = index + 1;
    }
  }
  if (!groups.length || allowGroups)
    return { scope: scopes.at(-1)!, prelude: prefix.slice(start), start };
}

function atRules(scope: Scope) {
  switch (scope) {
    case "root":
      return ["@panda"];
    case "composition":
      return ["@description", "@apply", ...queries];
    case "recipe":
      return ["@description", "@option", "@compound", "@defaults", "@slot", "@apply", ...queries];
    case "variant":
      return ["@slot", "@apply", ...queries];
    case "slot":
    case "style":
      return ["@apply", ...queries];
    default:
      return [];
  }
}

const properties = [...compositionNames, ...cssProperties.keys()];
const globalValues = ["inherit", "initial", "revert", "revert-layer", "unset"];

export function complete(
  document: TextDocument,
  position: Position,
  format: MarkupKind,
): CompletionItem[] {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const context = contextAt(css, offset);
  if (!context) return [];
  const { scope, prelude } = context;

  const items = (
    labels: readonly string[],
    prefix: string,
    kind: CompletionItemKind,
    help = (label: string) =>
      pandaHelp(label, format) ?? cssHelp(cssAtRules.get(label)?.description, format),
  ) => {
    const tail = /^[\w-]*/.exec(css.slice(offset))![0];
    const range = rangeAt(document, offset - prefix.length, offset + tail.length);
    return labels
      .filter((label) => label.startsWith(prefix.toLowerCase()))
      .map((label) => ({
        label,
        kind,
        documentation: help(label),
        textEdit: { range, newText: label },
      }));
  };

  const keyword = CompletionItemKind.Keyword;
  if (scope === "root") {
    const kind = kindPrelude.exec(prelude)?.[1];
    if (kind !== undefined) return items(pandaKinds, kind, keyword);
  }
  const word = wordPrelude.exec(prelude)?.[1];
  if (word !== undefined) {
    const rules = word === "" || word.startsWith("@") ? items(atRules(scope), word, keyword) : [];
    return styleScope(scope) && !word.startsWith("@")
      ? [
          ...rules,
          ...items(
            properties,
            word,
            CompletionItemKind.Property,
            (label) =>
              pandaHelp(label, format) ??
              (word ? cssHelp(cssProperty(label)?.description, format) : undefined),
          ),
        ]
      : rules;
  }
  if (styleScope(scope)) {
    const value = /^\s*([\w-]+)\s*:\s*([\w-]*)$/.exec(prelude);
    const property = value && cssProperty(value[1]!);
    if (property) {
      const entries = new Map(property.values?.map((item) => [item.name, item]));
      return items(
        [...new Set([...entries.keys(), ...globalValues])],
        value[2]!,
        CompletionItemKind.Value,
        (label) => cssHelp(entries.get(label)?.description, format),
      );
    }
  }
  return [];
}

type SymbolCompletion = {
  range: ReturnType<typeof rangeAt>;
  prefix: string;
} & (
  | { kind: "token" | "variable" }
  | { kind: "utility"; candidate: string }
  | { kind: "value"; category: string }
);

export function styleCompletionAt(
  document: TextDocument,
  position: Position,
): SymbolCompletion | undefined {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const { scope, prelude, start } = contextAt(css, offset, true)!;
  if (!styleScope(scope)) return;

  if (/^\s*@apply\s/.test(prelude)) {
    if (prelude.endsWith("\0")) return;
    const rule = applyStatement(css, start);
    if (!rule) return;
    const cursor = offset - rule.start;
    const candidate = splitApplyCandidates(rule.params).find(
      ({ start, end }) => start <= cursor && cursor <= end,
    );
    const from = candidate ? rule.start + candidate.start : offset;
    const end = candidate ? rule.start + candidate.end : offset;
    const prefix = candidate ? (splitApplyCandidates(css.slice(from, offset))[0]?.name ?? "") : "";
    return {
      kind: "utility",
      prefix,
      candidate: candidate?.name ?? "",
      range: rangeAt(document, from, end),
    };
  }

  if (!/^\s*[\w-]+\s*:/.test(prelude)) return;
  const func = /(?<![\w-])(token|var)\(\s*([\w.-]*)$/.exec(prelude);
  if (func) {
    const prefix = func[2]!;
    const tail = /^[\w.-]*/.exec(css.slice(offset))![0];
    return {
      kind: func[1] === "token" ? "token" : "variable",
      prefix,
      range: rangeAt(document, offset - prefix.length, offset + tail.length),
    };
  }

  const bare = /^\s*([\w-]+)\s*:\s*([\w.-]*)$/.exec(prelude);
  const category = bare && pandaPropertyCategory(bare[1]!);
  if (bare && category) {
    const prefix = bare[2]!;
    const tail = /^[\w.-]*/.exec(css.slice(offset))![0];
    return {
      kind: "value",
      category,
      prefix,
      range: rangeAt(document, offset - prefix.length, offset + tail.length),
    };
  }
}

function applyStatement(css: string, start: number) {
  const masked = maskCss(css.slice(start));
  const head = /^\s*@apply(?=\s)/.exec(masked);
  if (!head) return;
  const groups: string[] = [];
  const params = head[0].length;
  for (const { 0: token, index } of masked.slice(params).matchAll(/[()[\];{}]/g)) {
    if (token === "(" || token === "[") groups.push(token === "(" ? ")" : "]");
    else if (token === groups.at(-1)) groups.pop();
    else if (!groups.length && /[;{}]/.test(token))
      return {
        start: start + params,
        params: css.slice(start + params, start + params + index),
      };
  }
  return { start: start + params, params: css.slice(start + params) };
}

export function completeStyleSymbols(
  request: SymbolCompletion,
  environment: StyleEnvironment | undefined,
  fallback: CompletionItem[],
): CompletionList {
  const { prefix, range, kind } = request;
  if (!environment) return { isIncomplete: false, items: fallback };
  let labels: string[];
  let detail: string;
  if (kind === "utility") {
    labels = applySuggestions(prefix, request.candidate, environment.designSystem);
    detail = "Tailwind utility";
  } else if (kind === "value") {
    const category = `${request.category}.`;
    labels = [...environment.tokens, ...environment.compositions]
      .filter((name) => name.startsWith(`${category}${prefix}`))
      .map((name) => name.slice(category.length));
    detail = "Panda style or token";
  } else if (kind === "token") {
    labels = environment.tokens.filter((name) => name.startsWith(prefix));
    detail = "Panda token";
  } else {
    labels = environment.variables.filter((name) => name.startsWith(prefix));
    detail = "CSS custom property";
  }
  const limit = 120;
  const unique = [...new Set(labels)];
  const items = unique.slice(0, limit).map((label): CompletionItem => ({
    label,
    kind: kind === "utility" ? CompletionItemKind.Class : CompletionItemKind.Value,
    detail,
    textEdit: { range, newText: label },
  }));
  items.push(...fallback.filter(({ label }) => !unique.includes(label)));
  return { isIncomplete: unique.length > limit, items };
}

function applySuggestions(
  prefix: string,
  original: string,
  design: StyleEnvironment["designSystem"],
) {
  if (!design) return [];
  const namespace = design.theme.prefix ? `${design.theme.prefix}:` : "";
  const typed = namespace && prefix.startsWith(namespace) ? prefix.slice(namespace.length) : prefix;
  const offset = utilityBaseOffset(typed);
  const variants = typed.slice(0, offset);
  const candidate = /^(!?)([\w.-]*)(?:\/([\w.-]*))?!?$/.exec(typed.slice(offset));
  if (!candidate) return [];
  const [, important = "", utility = "", modifier] = candidate;
  const lead = namespace + variants + important;
  const trailing = original.endsWith("!") ? "!" : "";
  const classes = design.getClassList();
  if (modifier !== undefined) {
    const match = classes.find(([label]) => label === utility);
    return (match?.[1].modifiers ?? [])
      .filter((value) => value.startsWith(modifier))
      .map((value) => `${lead}${utility}/${value}${trailing}`);
  }
  const partial = namespace && namespace.startsWith(prefix) ? "" : utility;
  const existingModifier =
    /^!?[\w.-]+(\/.*?)(?:!)?$/.exec(original.slice(utilityBaseOffset(original)))?.[1] ?? "";
  return classes.flatMap(([label]) =>
    label.startsWith(partial) ? [lead + label + existingModifier + trailing] : [],
  );
}

export function hover(
  document: TextDocument,
  position: Position,
  format: MarkupKind,
): Hover | null {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const end = offset + /^@?[\w-]*/.exec(css.slice(offset))![0].length;
  const context = contextAt(css, end);
  if (!context) return null;
  const { scope, prelude } = context;
  const word = wordPrelude.exec(prelude)?.[1];
  const kind = scope === "root" && kindPrelude.exec(prelude)?.[1];
  const label = word || kind;
  if (!label) return null;

  const contents =
    kind || atRules(scope).includes(label)
      ? (pandaHelp(label, format) ?? cssHelp(cssAtRules.get(label)?.description, format))
      : styleScope(scope) && /^\s*:/.test(css.slice(end))
        ? (pandaHelp(label, format) ?? cssHelp(cssProperty(label)?.description, format))
        : undefined;
  return contents ? { range: rangeAt(document, end - label.length, end), contents } : null;
}

export function styleReferenceAt(
  document: TextDocument,
  position: Position,
): StyleReference | undefined {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const { scope, start } = contextAt(css, offset, true)!;
  const statement = /^[^;{}]*/.exec(maskCss(css.slice(start)))![0];
  const cursor = offset - start;
  const within = (index: number, length: number) => cursor >= index && cursor <= index + length;
  const inStyle = styleScope(scope);

  const apply = inStyle && applyStatement(css, start);
  if (apply) {
    const cursor = offset - apply.start;
    const candidate = splitApplyCandidates(apply.params).find(
      ({ start, end }) => start <= cursor && cursor <= end,
    );
    if (candidate) return { kind: "utility", name: candidate.name };
    return;
  }

  const declaration = /^\s*([\w-]+)\s*:\s*/.exec(statement);
  if (!declaration) return;
  const valueStart = declaration[0].length;
  const value = statement.slice(valueStart);
  for (const match of value.matchAll(/(?<![\w-])(var|token)\(\s*([\w.-]+)(?=\s*(?:,|\)|$))/g)) {
    const name = match[2]!;
    const index = valueStart + match.index + match[0].lastIndexOf(name);
    if (!within(index, name.length)) continue;
    if (match[1] === "var" && name.startsWith("--")) return { kind: "variable", name };
    if (match[1] === "token" && inStyle) return { kind: "panda-token", name };
  }

  const bare = inStyle && /^([\w.-]+)\s*$/.exec(value)?.[1];
  if (bare && within(valueStart, bare.length)) {
    return { kind: "value", property: declaration[1]!, name: bare };
  }
}

export function importDefinition(
  document: TextDocument,
  position: Position,
  file: string,
): Location | null {
  const css = document.getText();
  const offset = document.offsetAt(position);
  for (const match of css.matchAll(/@(?:import|reference)(?![\w-])/g)) {
    if (match.index > offset) break;
    const params = match.index + match[0].length;
    const target = cssImportTarget(css.slice(params));
    if (!target || offset < params + target.start || offset > params + target.end) continue;
    const context = contextAt(css, match.index);
    if (context?.scope !== "root" || context.prelude.trim() !== "") continue;
    const path = resolveCssImport(target.id, dirname(file));
    if (path) {
      const start = { line: 0, character: 0 };
      return { uri: pathToFileURL(path).href, range: { start, end: start } };
    }
  }
  return null;
}
