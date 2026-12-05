import presetBase from "@pandacss/preset-base";
import { getDefaultCSSDataProvider } from "vscode-css-languageservice";
import { compositionProps, styleProp, type PandaCss } from "./pandaCss";

const data = getDefaultCSSDataProvider();
export const cssProperties = new Map(
  data.provideProperties().map((property) => [property.name, property]),
);
export const cssAtRules = new Map(
  data.provideAtDirectives().map((rule) => [rule.name, rule]),
);
const byPandaName = new Map(
  [...cssProperties.values()].map((property) => [
    styleProp(property.name),
    property,
  ]),
);

export function cssProperty(name: string) {
  return cssProperties.get(name.toLowerCase()) ?? byPandaName.get(name);
}

type Utilities = Record<string, { shorthand?: string | string[] } | undefined>;

function utilityNames(utilities?: Utilities) {
  const names = new Set<string>();
  for (const [name, utility] of Object.entries(utilities ?? {})) {
    if (!utility) continue;
    names.add(name);
    const { shorthand } = utility;
    if (typeof shorthand === "string") names.add(shorthand);
    else for (const alias of shorthand ?? []) names.add(alias);
  }
  return names;
}

const baseUtilities = utilityNames(presetBase.utilities);

export function checkPandaProperties(panda?: PandaCss, utilities?: Utilities) {
  if (!panda?.declarations?.length) return [];
  const projectUtilities = utilities ? utilityNames(utilities) : undefined;
  return panda.declarations.flatMap(({ name, ...site }) => {
    const prop = styleProp(name);
    // CSS data may lag vendor/experimental properties. Don't warn on prefixes
    // or custom properties, and check names only: values can be Panda tokens.
    if (
      name.startsWith("-") ||
      cssProperty(name) ||
      Object.hasOwn(compositionProps, prop) ||
      baseUtilities.has(prop) ||
      projectUtilities?.has(prop)
    ) {
      return [];
    }
    return [
      {
        ...site,
        code: "panda-unknown-property",
        severity: "warning" as const,
        message: `Unknown CSS or Panda property: ${name}`,
      },
    ];
  });
}
