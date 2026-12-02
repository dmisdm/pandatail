import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pandatail } from "../src/vite";

const FIXTURE = join(import.meta.dir, "fixtures/project");
const out = mkdtempSync(join(tmpdir(), "pandatail-vite-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("vite plugin", () => {
  test("buildStart runs codegen + cssgen, driven by plugin options", async () => {
    const outdir = join(out, "styled-system");
    const plugin = pandatail({
      css: "app.css",
      cwd: FIXTURE,
      outdir,
      jsxStyleProps: "none",
      outfile: join(outdir, "styles.css"),
    }) as any;
    plugin.configResolved({ root: FIXTURE, command: "build" });
    const watched: string[] = [];
    await plugin.buildStart.call({ addWatchFile: (f: string) => watched.push(f) });

    expect(existsSync(join(outdir, "css/index.js"))).toBe(true);
    expect(readFileSync(join(outdir, "styles.css"), "utf8")).toContain(".bg_brand\\.500");
    expect(watched.some((f) => f.endsWith("app.css"))).toBe(true);
    // option reached Panda's config
    const types = readFileSync(join(outdir, "types/jsx.d.ts"), "utf8");
    expect(types.length).toBeGreaterThan(0);
  });
});
