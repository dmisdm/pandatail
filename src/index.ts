// Config-less: build a Panda compiler straight from a Tailwind stylesheet.
export {
  createPandatailProject,
  buildProject,
  formatDiagnostic,
  type PandatailOptions,
  type PandatailProject,
  type BuildOptions,
  type BuildResult,
} from "./project";

export { checkProject, checkPandaDocument, type CheckResult } from "./check";

// Preset: keep using panda.config.ts and just pull tokens from Tailwind.
export {
  tailwindPreset,
  loadTailwind,
  type TailwindPresetOptions,
  type LoadedTailwind,
} from "./preset";

export {
  extractTokens,
  extractTokensFromFile,
  type ExtractedToken,
  type ExtractOptions,
} from "./extract";
export { scanCss, type CssScan, type ScanCssOptions } from "./scanCss";
export {
  matchNamespace,
  TAILWIND_NAMESPACES,
  type NamespaceMapping,
  type PandaTokenCategory,
} from "./namespaces";
