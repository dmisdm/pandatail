import presetBase from "@pandacss/preset-base";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import postcss, { CssSyntaxError, type AtRule, type Declaration, type Root } from "postcss";
import { __unstable__loadDesignSystem } from "tailwindcss";
import type { Location } from "vscode-languageserver/node.js";
import { cssImportTarget, resolveCssImport } from "./cssImports";
import { recoverEditorCss } from "./editorCss";
import { themeEntries, tokensFromTheme, type TailwindDesignSystem } from "./extract";
import { deriveTokenPath, matchNamespace } from "./namespaces";
import { compositionProps, compositions, styleProp, utilityBaseOffset } from "./pandaCss";

export type StyleReference =
  | { kind: "variable" | "panda-token" | "utility"; name: string }
  | { kind: "value"; property: string; name: string };

export interface OpenStylesheet {
  file: string;
  uri: string;
  css: string;
}

export interface StyleEnvironment {
  designSystem?: TailwindDesignSystem;
  /** Only a complete model can rule out a utility or token. */
  complete: boolean;
  tokens: string[];
  variables: string[];
  compositions: string[];
  /** The graph declares a Panda config, which the CSS-only editor did not load. */
  pandaConfig: boolean;
}

type Definition = { location: Location; value: string; isDefault?: boolean };

export function pandaPropertyCategory(property: string): string | undefined {
  const name = styleProp(property);
  return Object.hasOwn(compositionProps, name)
    ? compositionProps[name as keyof typeof compositionProps]
    : propertyCategories.get(name);
}

const propertyCategories = new Map<string, string>();
for (const [name, utility] of Object.entries(presetBase.utilities ?? {})) {
  if (!utility || typeof utility.values !== "string") continue;
  propertyCategories.set(name, utility.values);
  const aliases = utility.shorthand;
  for (const alias of typeof aliases === "string" ? [aliases] : (aliases ?? []))
    propertyCategories.set(alias, utility.values);
}

/** Search the current stylesheet first, then open entry sheets that reference it. */
export async function styleDefinition(
  reference: StyleReference,
  origin: OpenStylesheet,
  open: OpenStylesheet[],
): Promise<Location | null> {
  const sources = stylesheetSources(origin, open);
  for (const file of sources.entries) {
    const index = indexStylesheet(file, sources);
    if (file !== sources.origin && !index.seen.has(sources.origin)) continue;
    const definition = await lookup(reference, index);
    if (definition) return definition;
  }
  return null;
}

/** Build a Tailwind model from CSS and open buffers only, never project code. */
export async function loadStyleEnvironment(
  origin: OpenStylesheet,
  open: OpenStylesheet[],
): Promise<StyleEnvironment | undefined> {
  const sources = stylesheetSources(origin, open, true);
  let entry = sources.origin;
  if (!sources.read(entry)) return;
  let index = indexStylesheet(entry, sources);
  if (!index.hasTheme) {
    // An importing entry supplies the context for a separate Panda stylesheet.
    for (const file of sources.entries) {
      if (file === sources.origin) continue;
      const importer = indexStylesheet(file, sources);
      if (!importer.seen.has(sources.origin)) continue;
      if (entry === sources.origin || importer.hasTheme) {
        entry = file;
        index = importer;
      }
      if (importer.hasTheme) break;
    }
  }

  // A detached .panda.css file can inherit its entire theme from a closed entry.
  let complete =
    index.complete && (index.hasTheme || entry !== sources.origin || !/\.panda\.css$/i.test(entry));
  const models = new Map<string, string>();
  const modelCss = (file: string) => {
    const cached = models.get(file);
    if (cached !== undefined) return cached;
    const root = sources.read(file)?.root.clone();
    if (!root) {
      complete = false;
      return "";
    }
    root.walkAtRules((rule) => {
      if (
        rule.name === "panda" ||
        rule.name === "plugin" ||
        rule.name === "config" ||
        index.blockedImports.has(rule.source) ||
        (rule.name === "apply" && !insideTailwindDefinition(rule))
      )
        rule.remove();
    });
    const css = root.toString();
    models.set(file, css);
    return css;
  };

  let designSystem: TailwindDesignSystem | undefined;
  try {
    designSystem = await __unstable__loadDesignSystem(modelCss(entry), {
      base: dirname(entry),
      async loadModule() {
        throw new Error("The editor theme does not load Tailwind modules");
      },
      async loadStylesheet(id, base) {
        const file = sources.resolveImport(id, base);
        if (!file || !index.seen.has(file)) {
          complete = false;
          return { path: id, base, content: "" };
        }
        return { path: file, base: dirname(file), content: modelCss(file) };
      },
    });
  } catch {
    // A malformed Tailwind directive can still leave useful graph symbols.
    complete = false;
  }

  const theme = designSystem ? themeEntries(designSystem) : new Map<string, string>();
  const tokens = designSystem
    ? tokensFromTheme(theme, designSystem.theme.prefix).map(({ category, path }) =>
        [category, ...path].join("."),
      )
    : [];
  return {
    designSystem,
    complete,
    tokens: [...new Set(tokens)],
    variables: [...new Set([...index.variables.keys(), ...theme.keys()])],
    compositions: [...index.styles.keys()],
    pandaConfig: index.pandaConfig,
  };
}

function insideTailwindDefinition(rule: AtRule): boolean {
  for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
    if (
      parent.type === "atrule" &&
      (parent.name === "theme" ||
        parent.name === "utility" ||
        parent.name === "custom-variant" ||
        (parent.name === "variant" && parent.parent?.type === "root"))
    )
      return true;
  }
  return false;
}

type ParsedStylesheet = { root: Root; uri: string; complete: boolean };

function stylesheetSources(origin: OpenStylesheet, open: OpenStylesheet[], recover = false) {
  const fileKey = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return resolve(file);
    }
  };
  const entry = fileKey(origin.file);
  const documents = new Map([[entry, origin]]);
  for (const doc of open) {
    const file = fileKey(doc.file);
    if (!documents.has(file)) documents.set(file, doc);
  }
  const parsed = new Map<string, ParsedStylesheet | undefined>();
  const read = (file: string) => {
    if (parsed.has(file)) return parsed.get(file);
    const doc = documents.get(file);
    const uri = doc?.uri ?? pathToFileURL(file).href;
    let sheet: ParsedStylesheet | undefined;
    try {
      const css = doc?.css ?? readFileSync(file, "utf8");
      try {
        sheet = {
          root: postcss.parse(css, { from: file, map: false }),
          uri,
          complete: true,
        };
      } catch (error) {
        if (recover && error instanceof CssSyntaxError)
          sheet = { ...recoverEditorCss(css, file), uri };
      }
    } catch {
      // An imported file can disappear after resolution.
    }
    parsed.set(file, sheet);
    return sheet;
  };
  const imports = new Map<string, string | undefined>();
  const resolveImport = (id: string, base: string) => {
    const key = `${base}\0${id}`;
    if (imports.has(key)) return imports.get(key);
    let file = resolveCssImport(id, base);
    // A new relative stylesheet may only exist in the editor so far.
    if (!file && !id.startsWith("//") && (/^\.\.?[/\\]/.test(id) || isAbsolute(id))) {
      const path = resolve(base, id);
      if (/\.css$/i.test(path) && documents.has(path)) file = path;
      else if (documents.has(`${path}.css`)) file = `${path}.css`;
    }
    imports.set(key, file);
    return file;
  };
  return { origin: entry, entries: [...documents.keys()], read, resolveImport };
}

function indexStylesheet(
  entry: string,
  { read, resolveImport }: ReturnType<typeof stylesheetSources>,
) {
  const seen = new Set<string>();
  const active = new Set<string>();
  const blockedImports = new Set<AtRule["source"]>();
  let complete = true;
  let hasTheme = false;
  let pandaConfig = false;
  const theme = new Map<string, Definition>();
  const variables = new Map<string, Definition>();
  const utilities = new Map<string, Location>();
  const styles = new Map<string, Location>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const sheet = read(file);
    if (!sheet) {
      complete = false;
      return;
    }
    complete &&= sheet.complete;
    const { root, uri } = sheet;
    active.add(file);
    root.walk((node) => {
      if (node.type === "atrule") {
        if (node.name === "import" || node.name === "reference") {
          const target = cssImportTarget(node.params);
          const imported = target && resolveImport(target.id, dirname(file));
          if (imported && !active.has(imported)) visit(imported);
          else {
            complete = false;
            // Tailwind must not recursively expand a cycle. Other repeated
            // imports still matter (e.g. a reference followed by an import).
            blockedImports.add(node.source);
          }
        } else if (node.name === "theme") {
          hasTheme = true;
        } else if (node.name === "plugin" || node.name === "config") {
          complete = false;
        } else if (node.name === "utility" && /^[\w-]+\*?$/.test(node.params)) {
          utilities.set(node.params, atRuleLocation(node, node.params, uri));
        } else if (node.name === "panda" && node.parent?.type === "root") {
          pandaConfig ||= /^config(?:\s|$)/.test(node.params);
          const [, kind, name] = /^([\w-]+)\s+([\w.-]+)$/.exec(node.params) ?? [];
          if (kind && name && Object.hasOwn(compositions, kind)) {
            const category = compositions[kind as keyof typeof compositions];
            styles.set(
              `${category}.${name.replace(/\.DEFAULT$/, "")}`,
              atRuleLocation(node, name, uri),
            );
          }
        }
      } else if (node.type === "decl" && node.prop.startsWith("--")) {
        const definition = {
          location: location(node, uri, 0, node.prop.length),
          value: node.value,
        };
        if (node.parent?.type === "atrule" && node.parent.name === "theme") {
          const isDefault = node.parent.params.split(/\s+/).includes("default");
          if (node.value === "initial") {
            const prefix = node.prop.endsWith("*") ? node.prop.slice(0, -1) : undefined;
            for (const [name, current] of theme) {
              if (
                (prefix ? name.startsWith(prefix) : name === node.prop) &&
                (!isDefault || current.isDefault)
              )
                theme.delete(name);
            }
          } else if (!isDefault || theme.get(node.prop)?.isDefault !== false) {
            theme.set(node.prop, { ...definition, isDefault });
          }
        } else if (node.parent?.type === "rule") {
          const base = node.parent.selectors.some(
            (selector) => selector === ":root" || selector === ":host",
          );
          if (base || !variables.has(node.prop)) variables.set(node.prop, definition);
        }
      }
    });
    active.delete(file);
  };
  visit(entry);
  return {
    seen,
    theme,
    variables,
    utilities,
    styles,
    complete,
    hasTheme,
    pandaConfig,
    blockedImports,
  };
}

function location(
  node: AtRule | Declaration,
  uri: string,
  index: number,
  length: number,
): Location {
  const { start, end } = node.rangeBy({ index, endIndex: index + length });
  return {
    uri,
    range: {
      start: { line: start.line - 1, character: start.column - 1 },
      end: { line: end.line - 1, character: end.column - 1 },
    },
  };
}

function atRuleLocation(node: AtRule, name: string, uri: string) {
  const params = node.raws.params?.raw ?? node.params;
  const index =
    1 + node.name.length + (node.raws.afterName?.length ?? 0) + params.lastIndexOf(name);
  return location(node, uri, index, name.length);
}

async function lookup(reference: StyleReference, index: ReturnType<typeof indexStylesheet>) {
  const { theme, variables, styles, utilities } = index;
  const { kind, name } = reference;
  if (kind === "variable") return (theme.get(name) ?? variables.get(name))?.location;
  if (kind === "utility") return utilityDefinition(name, theme, variables, utilities);

  let path = name;
  if (kind === "value") {
    const prop = styleProp(reference.property);
    if (Object.hasOwn(compositionProps, prop)) {
      return styles.get(`${compositionProps[prop as keyof typeof compositionProps]}.${name}`);
    }
    const category = pandaPropertyCategory(prop);
    if (!category) return;
    // A normal CSS keyword is not necessarily a token, even if the names match.
    path = `${category}.${name}`;
  }
  for (const [key, definition] of theme) {
    const token = matchNamespace(key);
    if (
      token &&
      token.rest !== "DEFAULT" &&
      `${token.mapping.category}.${deriveTokenPath(token.rest).join(".")}` === path
    )
      return definition.location;
  }
}

async function utilityDefinition(
  name: string,
  theme: Map<string, Definition>,
  variables: Map<string, Definition>,
  utilities: Map<string, Location>,
) {
  const utility = name.slice(utilityBaseOffset(name)).replace(/^!|!$/g, "");
  const direct = utilities.get(utility);
  if (direct) return direct;
  const functional = [...utilities].find(
    ([key]) => key.endsWith("*") && utility.startsWith(key.slice(0, -1)),
  );
  if (functional) return functional[1];

  try {
    // Build a provenance-only theme from authored declarations. Without `inline`,
    // Tailwind exposes which theme variables a utility uses even for CSS aliases.
    // No project CSS directives, plugins, or config are evaluated by the editor.
    const declarations = [...theme].map(([prop, { value }]) => `${postcss.decl({ prop, value })};`);
    const ds = await __unstable__loadDesignSystem(`@theme { ${declarations.join("\n")} }`);
    const css = ds.candidatesToCss([utility])[0];
    for (const match of css?.matchAll(/\bvar\(\s*(--[\w-]+)/g) ?? []) {
      const definition = theme.get(match[1]!) ?? variables.get(match[1]!);
      if (definition) return definition.location;
    }
  } catch {
    // A static utility or an unresolvable editor snapshot may have no definition.
  }
}
