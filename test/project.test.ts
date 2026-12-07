import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkLoadedProject, checkProject } from "../src/check";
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

describe("linked workspace stylesheets", () => {
  test.each([
    ["@import", "@gaile-lms/design-system/style.css"],
    ["@import", "@gaile-lms/design-system"],
    ["@reference", "@gaile-lms/design-system"],
  ])("%s %s preserves theme and Panda metadata", async (directive, id) => {
    const { cwd, entry, style, theme, sources, usage, ignored } =
      linkedWorkspace();
    writeFileSync(entry, `${directive} "${id}";`);

    const project = await createPandatailProject({ cwd, css: "app.css" });
    expect(project.dependencies).toEqual([entry, style, theme]);
    expect(project.cssScan).toMatchObject({
      sources: [sources],
      excludes: [ignored],
      conditions: { linked: "&:where(.linked, .linked *)" },
    });
    expect(project.cssScan?.panda?.references).toEqual([
      expect.objectContaining({ name: "colors.workspace", file: style }),
    ]);
    expect(checkLoadedProject(project)).toEqual({
      files: [usage],
      diagnostics: [],
    });

    const result = buildProject(project);
    expect(result.artifacts).toBeGreaterThan(0);
    const css = readFileSync(result.cssPath!, "utf8");
    expect(css).toContain("--colors-workspace: var(--color-workspace)");
    expect(css).toContain(".linked\\:bg_workspace:where(.linked, .linked *)");
    expect(css).toContain(".workspaceCard");
    expect(css).toContain("border-radius: 7px");
  });

  test("the consumer builds shared components and local stories with its own config", async () => {
    const { cwd, style, usage } = linkedWorkspace();
    const sharedConfig = join(dirname(style), "panda.json");
    appendFileSync(style, '\n@panda config "./panda.json";');
    writeFileSync(
      sharedConfig,
      JSON.stringify({
        outdir: "library-output",
        theme: { extend: { tokens: { spacing: { 16: { value: "4rem" } } } } },
      }),
    );
    writeFileSync(
      usage,
      'import { workspaceCard } from "@system/recipes"; export const card = workspaceCard();',
    );

    mkdirSync(join(cwd, ".storybook"));
    mkdirSync(join(cwd, "stories"));
    const story = join(cwd, "stories/specimen.tsx");
    const localConfig = join(cwd, ".storybook/panda.json");
    writeFileSync(
      join(cwd, ".storybook/preview.css"),
      `
      @import "@gaile-lms/design-system/style.css";
      @source "../stories";
      @panda config "./panda.json";
      @panda text-style specimen { font-size: 2rem; }
      `,
    );
    writeFileSync(
      localConfig,
      JSON.stringify({
        importMap: "@system",
        outdir: "styled-system",
        staticCss: { css: [{ properties: { textStyle: ["specimen"] } }] },
      }),
    );
    writeFileSync(
      story,
      'import { Grid } from "@system/jsx"; export const Specimen = <Grid gap="16" />;',
    );

    const project = await createPandatailProject({
      cwd,
      css: ".storybook/preview.css",
    });
    expect(project.outdir).toBe(join(cwd, "styled-system"));
    expect(project.dependencies).toContain(sharedConfig);
    expect(project.dependencies).toContain(localConfig);
    const result = buildProject(project);
    expect(result.files.sort()).toEqual([story, usage].sort());
    expect(result.diagnostics).toEqual([]);
    const css = readFileSync(result.cssPath!, "utf8");
    expect(css).toContain(".workspaceCard");
    expect(css).toContain(".textStyle_specimen");
    expect(css).toMatch(/\.gap_16\s*\{\s*gap: var\(--spacing-16\);/);
    expect(css).toContain("--spacing-16: 4rem;");
  });

  test("unexported package styles keep Tailwind's resolution error", async () => {
    const { cwd, entry } = linkedWorkspace();
    writeFileSync(entry, '@import "@gaile-lms/design-system/css/theme.css";');
    expect((await checkProject({ cwd, css: "app.css" })).diagnostics).toEqual([
      expect.objectContaining({
        code: "project-load",
        file: entry,
        message: expect.stringContaining("is not exported"),
      }),
    ]);
  });

  test("build and check report invalid CSS at the workspace file", async () => {
    const { cwd, entry, style } = linkedWorkspace();
    writeFileSync(entry, '@reference "@gaile-lms/design-system";');
    writeFileSync(style, "\n@panda recipe workspaceCard {\n");
    const options = { cwd, css: "app.css" };
    await expect(createPandatailProject(options)).rejects.toThrow(
      `${style}:2:1: error [css-syntax] Unclosed block`,
    );
    expect((await checkProject(options)).diagnostics).toEqual([
      expect.objectContaining({
        code: "css-syntax",
        file: style,
        message: "Unclosed block",
        location: expect.objectContaining({ start: { line: 2, column: 1 } }),
      }),
    ]);
  });
});

function linkedWorkspace() {
  const root = realpathSync(mkdtempSync(join(out, "linked-")));
  const cwd = join(root, "app");
  const pkg = join(root, "design-system");
  const scope = join(cwd, "node_modules/@gaile-lms");
  const sources = join(pkg, "components");
  mkdirSync(scope, { recursive: true });
  mkdirSync(join(pkg, "css"), { recursive: true });
  mkdirSync(sources);
  symlinkSync(pkg, join(scope, "design-system"), "junction");
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@gaile-lms/design-system",
      exports: {
        ".": {
          import: "./index.js",
          style: "./css/index.css",
          default: "./index.js",
        },
        "./style.css": "./css/index.css",
      },
    }),
  );
  writeFileSync(join(pkg, "index.js"), 'throw new Error("Not a stylesheet");');
  const entry = join(cwd, "app.css");
  const style = join(pkg, "css/index.css");
  const theme = join(pkg, "css/theme.css");
  const usage = join(sources, "card.ts");
  const ignored = join(sources, "ignored.ts");
  writeFileSync(
    style,
    `
    @import "./theme";
    @source "../components";
    @source not "../components/ignored.ts";
    @custom-variant linked (&:where(.linked, .linked *));
    @panda recipe workspaceCard {
      background-color: token(colors.workspace);
      border-radius: 7px;
    }
  `,
  );
  writeFileSync(theme, "@theme { --color-workspace: #123456; }");
  writeFileSync(
    usage,
    `
    import { css } from "../../app/styled-system/css";
    import { workspaceCard } from "../../app/styled-system/recipes";
    export const style = css({ _linked: { bg: "workspace" } });
    export const card = workspaceCard();
  `,
  );
  writeFileSync(
    ignored,
    'import { css } from "../../app/styled-system/css"; css({ color: "red" });',
  );
  return { cwd, entry, style, theme, sources, usage, ignored };
}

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
