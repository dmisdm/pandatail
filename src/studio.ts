import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolvePandatailConfig, type PandatailOptions } from "./project";

export async function studioConfig(options: PandatailOptions) {
  const { config, dependencies, warnings } = await resolvePandatailConfig(options, true);
  for (const warning of warnings) console.warn(`pandatail: warning: ${warning}`);
  return { ...config, dependencies: [...(config.dependencies ?? []), ...dependencies] };
}

export async function runPandatailStudio(
  options: PandatailOptions,
  { port, noOpen }: { port?: string; noOpen?: boolean },
): Promise<number> {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("@pandacss/dev/package.json");
  const { bin, version } = require(manifestPath) as { bin: { panda: string }; version: string };
  const [major, minor] = version.split(".");
  if (major !== "2" || !(Number(minor) >= 4)) {
    throw new Error(`studio requires Panda CSS 2.4 or newer (found ${version})`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const dir = mkdtempSync(join(tmpdir(), "pandatail-studio-"));
  try {
    const config = join(dir, "panda.config.mjs");
    const entry = new URL(import.meta.url.endsWith(".ts") ? "./studio.ts" : "./studio.js", import.meta.url);
    // Load at runtime, outside Panda's config bundler, so native modules resolve from Pandatail.
    writeFileSync(config, `
const { studioConfig } = await import(new URL(${JSON.stringify(entry.href)}).href);
export default await studioConfig(${JSON.stringify({ ...options, cwd })});
`);
    const args = [resolve(dirname(manifestPath), bin.panda), "studio", "--cwd", cwd, "--config", config];
    if (port !== undefined) args.push(`--port=${port}`);
    if (noOpen) args.push("--no-open");
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    try {
      return await new Promise<number>((done, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => done(code ?? (signal ? 128 + constants.signals[signal] : 1)));
      });
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
