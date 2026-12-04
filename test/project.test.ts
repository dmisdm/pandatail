import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, createPandatailProject } from "../src/project";

const FIXTURE = join(import.meta.dir, "fixtures/project");
const out = mkdtempSync(join(tmpdir(), "pandatail-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("config-less project (no panda.config.ts)", () => {
  test("tokens, @source and @custom-variant all come from the CSS", async () => {
    const outdir = join(out, "a", "styled-system");
    const project = await createPandatailProject({ css: "app.css", cwd: FIXTURE, outdir });
    const r = buildProject(project, { outfile: join(outdir, "styles.css") });
    const css = readFileSync(join(outdir, "styles.css"), "utf8");

    // @theme → tokens, still pointing at Tailwind's variables
    expect(css).toContain("--colors-brand-500: var(--color-brand-500)");
    expect(css).toContain(".bg_brand\\.500");
    // @source "./ui" brought in ui/b.tsx; `@source not` kept ignored.tsx out
    expect(css).toContain(".c_red\\.500");
    expect(css).not.toContain(".c_lime");
    // @custom-variant → conditions (dark replaces preset-base's default)
    expect(css).toContain(".dark\\:bg_blue\\.900:where(.dark, .dark *)");
    expect(css).toContain("@media (pointer: coarse)");
    expect(css).toContain(".hocus\\:p_2:hover, .hocus\\:p_2:focus");

    expect(r.artifacts).toBeGreaterThan(0);
    expect(existsSync(join(outdir, "css/index.js"))).toBe(true);
    // the unmappable variant is surfaced rather than silently ignored
    expect(project.warnings.some((w) => w.includes("fancy"))).toBe(true);
  });

  test("an optional panda.config.ts is merged on top", async () => {
    const outdir = join(out, "b", "styled-system");
    const project = await createPandatailProject({
      css: "app.css",
      cwd: FIXTURE,
      config: "panda.config.ts",
      outdir,
    });
    buildProject(project, { outfile: join(outdir, "styles.css") });
    const css = readFileSync(join(outdir, "styles.css"), "utf8");
    expect(css).toContain(".textStyle_heading");
    expect(css).toContain(".bg_brand\\.500"); // still there
  });

  test("a missing entry stylesheet fails with a clear message", async () => {
    await expect(createPandatailProject({ css: "nope.css", cwd: FIXTURE })).rejects.toThrow(
      /CSS entry not found/,
    );
  });
});

describe("cli", () => {
  test("pandatail build writes styled-system and a stylesheet", async () => {
    const outdir = join(out, "cli", "styled-system");
    const proc = Bun.spawn(
      ["bun", join(import.meta.dir, "../src/cli.ts"), "build", "--css", "app.css", "--outdir", outdir],
      { cwd: FIXTURE, stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    expect(await new Response(proc.stderr).text()).not.toContain("Error");
    expect(code).toBe(0);
    expect(existsSync(join(outdir, "styles.css"))).toBe(true);
    expect(readFileSync(join(outdir, "styles.css"), "utf8")).toContain(".bg_brand\\.500");
  });

  test("--css takes precedence over --shadcn even without components.json", async () => {
    const outfile = join(out, "explicit.css");
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "cssgen",
        "--shadcn",
        "--css",
        "app.css",
        "-o",
        outfile,
      ],
      { cwd: FIXTURE, stdout: "pipe", stderr: "pipe" },
    );
    expect(await proc.exited).toBe(0);
    expect(readFileSync(outfile, "utf8")).toContain(".bg_brand\\.500");
  });

  test.each([
    ["missing config", undefined, "--shadcn could not find"],
    ["invalid JSON", "{", "invalid JSON in"],
    [
      "missing stylesheet setting",
      '{"tailwind":{}}',
      'non-empty "tailwind.css" path',
    ],
  ])("--shadcn reports %s", async (_label, config, message) => {
    const cwd = mkdtempSync(join(out, "shadcn-"));
    if (config !== undefined)
      writeFileSync(join(cwd, "components.json"), config);
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "--shadcn",
        "--cwd",
        cwd,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await proc.exited).toBe(1);
    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toContain(message);
    expect(stderr).toContain("components.json");
  });

  test("either --css or --shadcn is required", async () => {
    const proc = Bun.spawn(
      ["bun", join(import.meta.dir, "../src/cli.ts"), "build"],
      {
        cwd: FIXTURE,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(1);
  });
});

describe("options override config", () => {
  test("jsxStyleProps / jsxFramework options reach the Panda config", async () => {
    const project = await createPandatailProject({
      css: "app.css",
      cwd: FIXTURE,
      outdir: join(out, "c", "styled-system"),
      jsxStyleProps: "minimal",
      jsxFramework: "preact",
    });
    expect(project.config.jsxStyleProps).toBe("minimal");
    expect(project.config.jsxFramework).toBe("preact");
  });
});
