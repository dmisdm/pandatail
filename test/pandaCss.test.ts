import { expect, test } from "bun:test";
import { compile, optimize } from "@tailwindcss/node";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPandaDocument, checkProject } from "../src/check";
import { buildProject, createPandatailProject } from "../src/project";
import { tailwindPreset } from "../src/preset";
import { scanCss } from "../src/scanCss";

const cwd = join(import.meta.dir, "fixtures/css-config");
const css = "app.css";

function withTemp(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pandatail-css-config-"));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("@panda builds typed compositions and a recipe using Tailwind tokens", () =>
  withTemp(async (dir) => {
    const outdir = join(dir, "styled-system");
    const project = await createPandatailProject({ cwd, css, outdir });
    expect(project.dependencies).toEqual([
      join(cwd, css),
      join(cwd, "styles/design.panda.css"),
      join(cwd, "styles/panda.json"),
    ]);
    const result = buildProject(project);
    expect(result.files).toEqual([join(cwd, "card.ts")]);
    expect(result.diagnostics).toEqual([]);
    const output = readFileSync(result.cssPath!, "utf8");
    expect(output).toContain("--colors-panel: var(--color-panel)");
    expect(output).toContain(".textStyle_title");
    expect(output).toContain("line-height: var(--text-title--line-height)");
    expect(output).toContain(".layerStyle_surface\\.raised");
    expect(output).toContain(".card:hover");
    expect(output).toContain(".card .card-caption");
    expect(output).toContain("border-color: var(--colors-panel-border)");
    expect(output).toContain("box-shadow: var(--shadows-raised)");
    expect(output).toContain(".card--density_compact");
    expect(output).toContain(".card--density_regular");
    expect(readFileSync(join(outdir, "recipes/card.d.ts"), "utf8")).toMatch(
      /density.+compact/,
    );
  }));

test("@slot emits part styles and option overrides in a generated recipe", () =>
  withTemp(async (dir) => {
    writeFileSync(join(dir, css), `
      @theme { --color-panel: #ddeeff; }
      @panda recipe card {
        @slot root { @apply bg-panel; }
        @slot title { color: red; }
        @option density compact { @slot title { padding: 4px; } }
        @defaults { density: compact; }
      }
    `);
    const project = await createPandatailProject({
      cwd: dir,
      css,
      config: { staticCss: { recipes: "*" } },
    });
    const result = buildProject(project);
    expect(result.diagnostics).toEqual([]);
    const output = readFileSync(result.cssPath!, "utf8");
    expect(output).toMatch(/\.card__root\s*\{[^}]*background-color: var\(--color-panel\);/);
    expect(output).toMatch(/\.card__title\s*\{[^}]*color: red;/);
    expect(output).toMatch(/\.card__title--density_compact\s*\{[^}]*padding: 4px;/);
    // Import the runtime generated into this test's temporary directory.
    const { card } = await import(join(dir, "styled-system/recipes/card.js"));
    expect(card()).toMatchObject({
      root: expect.stringContaining("card__root"),
      title: expect.stringContaining("card__title--density_compact"),
    });
  }));

test("Tailwind @reference keeps Panda definitions out of emitted CSS", async () => {
  const input = readFileSync(join(cwd, css), "utf8");
  const tailwind = await compile(input, { base: cwd, onDependency: () => {} });
  const built = tailwind.build(["bg-panel"]);
  expect(built).toContain(".bg-panel");
  expect(built).toContain("--text-title--line-height: 1.25");
  expect(built).not.toContain("@panda");
  expect(optimize(built).code).toContain(".bg-panel");
});

test("inline @panda styles also work in the preset API", async () => {
  const preset = await tailwindPreset({
    css: `
    @theme { --color-canvas: #fff; }
    @panda animation-style pulse { animation-duration: 200ms; }
    @panda layer-style surface.DEFAULT { --panel-gap: 1rem; }
    @panda layer-style surface.flat { background-color: canvas; }
  `,
  });
  expect(preset.theme?.extend).toMatchObject({
    animationStyles: { pulse: { value: { animationDuration: "200ms" } } },
    layerStyles: {
      surface: {
        DEFAULT: { value: { "--panel-gap": "1rem" } },
        flat: { value: { backgroundColor: "canvas" } },
      },
    },
  });
});

test("native @apply emits compositions, recipe styles and helpers from @reference", () =>
  withTemp(async (dir) => {
    const entry = `
      @reference "./styles.panda.css";
      @theme static {
        --text-title: 2rem;
        --text-title--line-height: 1.25;
        --font-weight-semibold: 600;
        --color-panel: #ddeeff;
        --radius-panel: 9px;
        --shadow-panel: 0 1px 6px #0002;
        --animate-quiet: quiet 2s ease;
        @keyframes quiet { to { opacity: .5; } }
      }
    `;
    writeFileSync(join(dir, css), entry);
    writeFileSync(
      join(dir, "styles.panda.css"),
      `
      @panda text-style title { @apply text-title font-semibold; }
      @panda layer-style surface {
        @apply bg-panel rounded-panel;
        &:hover { @apply bg-panel/50; }
      }
      @panda animation-style quiet { @apply animate-quiet; }
      @panda recipe card {
        @apply bg-panel shadow-panel;
        outline-color: var(--custom-outline);
        @option density compact { @apply p-[10px] hover:bg-panel/50; }
        @defaults { density: compact; }
      }
    `,
    );
    writeFileSync(
      join(dir, "card.ts"),
      `
      import { css } from "styled-system/css";
      import { card } from "styled-system/recipes";
      css({ textStyle: "title", layerStyle: "surface", animationStyle: "quiet" });
      card({ density: "compact" });
    `,
    );
    const project = await createPandatailProject({
      cwd: dir,
      css,
      include: ["./card.ts"],
      config: { globalVars: { "--custom-outline": "black" } },
    });
    const result = buildProject(project, { codegen: false });
    expect(result.diagnostics).toEqual([]);
    const output = readFileSync(result.cssPath!, "utf8");
    expect(output).toMatch(
      /\.textStyle_title\s*\{[^}]*font-size: var\(--text-title\);[^}]*line-height: var\(--tw-leading, var\(--text-title--line-height\)\);[^}]*font-weight: var\(--font-weight-semibold\);/,
    );
    expect(output).toMatch(
      /\.layerStyle_surface\s*\{[^}]*background-color: var\(--color-panel\);[^}]*border-radius: var\(--radius-panel\);|\.layerStyle_surface\s*\{[^}]*border-radius: var\(--radius-panel\);[^}]*background-color: var\(--color-panel\);/,
    );
    expect(output).toMatch(
      /\.layerStyle_surface:hover\s*\{[^}]*background-color: color-mix\(in oklab, var\(--color-panel\) 50%, transparent\);/,
    );
    expect(output).toMatch(
      /\.animationStyle_quiet\s*\{[^}]*animation: var\(--animate-quiet\);/,
    );
    expect(output).toMatch(
      /\.card\s*\{[^}]*box-shadow: var\(--tw-inset-shadow\),[^}]*var\(--tw-shadow\);/,
    );
    expect(output).toMatch(/\.card--density_compact\s*\{[^}]*padding: 10px;/);
    expect(output).toMatch(
      /@media \(hover: hover\)\s*\{\s*\.card--density_compact:hover\s*\{[^}]*background-color: color-mix\(/,
    );
    expect(output).toMatch(
      /@property --tw-font-weight\s*\{\s*syntax: ['"]\*['"];\s*inherits: false;\s*\}/,
    );
    for (const name of [
      "--tw-shadow",
      "--tw-inset-shadow",
      "--tw-ring-shadow",
      "--tw-inset-ring-shadow",
      "--tw-ring-offset-shadow",
    ]) {
      expect(output).toMatch(
        new RegExp(`@property ${name}\\s*\\{[^}]*initial-value: 0 0 #0000;`),
      );
    }
    expect(output).toContain("--custom-outline: black");
    expect(output).not.toContain("@apply");
    const tw = await compile(entry, { base: dir, onDependency() {} });
    const tailwind = tw.build([]);
    expect(tailwind).toContain("--font-weight-semibold: 600;");
    expect(tailwind).toContain("@keyframes quiet");
    expect(tailwind).not.toContain("@panda");
    expect(tailwind).not.toContain("@property --tw-");
  }));

test("the preset resolves prefixed utilities without reading Panda config", async () => {
  const preset = await tailwindPreset({
    css: `
    @theme prefix(tw) { --color-panel: #abc; }
    @panda layer-style surface { @apply tw:bg-panel }
    @panda config "./missing.json"
  `,
  });
  expect(preset.theme?.extend?.layerStyles?.surface).toMatchObject({
    value: { backgroundColor: "var(--tw-color-panel)" },
  });
});

test("@apply uses Tailwind's order within each list and authored order between statements", () =>
  withTemp(async (dir) => {
    writeFileSync(
      join(dir, css),
      `
      @panda layer-style precedence {
        display: grid;
        @apply flex block;
        @apply p-[10px];
        padding: 12px;
        @apply [color:purple]!;
        color: teal;
        @apply [color:orange];
      }
    `,
    );
    writeFileSync(
      join(dir, "usage.ts"),
      `
      import { css } from "styled-system/css";
      css({ layerStyle: "precedence" });
    `,
    );
    const project = await createPandatailProject({
      cwd: dir,
      css,
      include: ["./usage.ts"],
    });
    const result = buildProject(project, { codegen: false });
    const output = readFileSync(result.cssPath!, "utf8");
    expect(output).toContain(".layerStyle_precedence");
    expect(output).toContain("display: flex;");
    expect(output).toContain("padding: 12px;");
    expect(output).toContain("color: purple !important;");
    expect(output).not.toMatch(
      /display: (block|grid);|padding: 10px;|color: (teal|orange);/,
    );
  }));

test("unrepresentable Tailwind utility expansions report the authored @apply", async () => {
  const input = `
    @utility layered { @layer extra { color: red; } }
    @panda layer-style panel { @apply layered; }
  `;
  await expect(tailwindPreset({ css: input })).rejects.toThrow(
    "Cannot represent Tailwind @apply layered in @panda: generated @layer is not supported",
  );
});

test("syntax-only checks accept utility lists without loading the project", () => {
  const input = `
    @reference "./missing.css";
    @plugin "./missing.js";
    @panda config "./missing.json";
    @panda text-style title { @apply utility-that-needs-a-project; }
  `;
  expect(checkPandaDocument(input, join(cwd, "buffer.panda.css"))).toEqual([]);
});

test.each(["import", "reference"])(
  "@%s resolves @apply in a linked workspace stylesheet",
  (directive) =>
    withTemp(async (temp) => {
      const root = realpathSync(temp);
      const dir = join(root, "app");
      const workspace = join(root, "workspace");
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      mkdirSync(workspace);
      symlinkSync(workspace, join(dir, "node_modules/design"), "junction");
      writeFileSync(
        join(workspace, "package.json"),
        JSON.stringify({ exports: { ".": { style: "./style.css" } } }),
      );
      const sheet = join(workspace, "style.css");
      const theme = join(workspace, "theme.css");
      writeFileSync(theme, "@theme static { --radius-workspace: 12px; }");
      writeFileSync(
        sheet,
        `
      @import "./theme.css";
      @utility workspace-polish { @apply rounded-workspace; }
      @panda layer-style workspace { @apply workspace-polish; }
    `,
      );
      const entry = join(dir, css);
      writeFileSync(entry, `@${directive} "design";`);
      writeFileSync(
        join(dir, "usage.ts"),
        `
      import { css } from "styled-system/css";
      css({ layerStyle: "workspace" });
    `,
      );
      const options = { cwd: dir, css, include: ["./usage.ts"] };
      const project = await createPandatailProject(options);
      expect(project.dependencies).toEqual([entry, sheet, theme]);
      const result = buildProject(project, { codegen: false });
      const output = readFileSync(result.cssPath!, "utf8");
      const value =
        directive === "reference"
          ? "var(--radius-workspace, 12px)"
          : "var(--radius-workspace)";
      expect(output).toContain(".layerStyle_workspace");
      expect(output).toContain(`border-radius: ${value};`);

      writeFileSync(
        sheet,
        `@panda layer-style workspace {
  @apply flex /* workspace-unknown */
    workspace-unknown;
}`,
      );
      const checked = await checkProject(options);
      expect(checked.diagnostics).toEqual([
        expect.objectContaining({
          code: "panda-apply",
          file: sheet,
          message: expect.stringContaining(
            "Cannot apply unknown utility class `workspace-unknown`",
          ),
          location: {
            start: { line: 3, column: 5 },
            end: { line: 3, column: 22 },
          },
        }),
      ]);
      await expect(createPandatailProject(options)).rejects.toThrow(
        `${sheet}:3:5:`,
      );
    }),
);

test("JSON can override @panda styles, but explicit config and options still win", () =>
  withTemp(async (dir) => {
    writeFileSync(
      join(dir, css),
      `
      @panda text-style title { font-size: 1rem; }
      @panda config "./panda.json";
    `,
    );
    writeFileSync(
      join(dir, "panda.json"),
      JSON.stringify({
        include: ["./json.ts"],
        outdir: "from-json",
        theme: {
          extend: { textStyles: { title: { value: { fontSize: "2rem" } } } },
        },
      }),
    );
    const options = { cwd: dir, css };
    const json = await createPandatailProject(options);
    expect(json.config.theme.textStyles.title.value.fontSize).toBe("2rem");
    expect(json.config.include).toEqual(["./json.ts"]);
    expect(json.config.outdir).toBe("from-json");

    const override = await createPandatailProject({
      ...options,
      config: {
        outdir: "from-config",
        theme: {
          extend: { textStyles: { title: { value: { fontSize: "3rem" } } } },
        },
      },
      outdir: "explicit",
      include: ["./explicit.ts"],
    });
    expect(override.config.theme.textStyles.title.value.fontSize).toBe("3rem");
    expect(override.config.include).toEqual(["./explicit.ts"]);
    expect(override.config.outdir).toBe("explicit");
  }));

test("invalid @panda JSON reports the config path", () =>
  withTemp(async (dir) => {
    writeFileSync(join(dir, css), '@panda config "./panda.json";');
    writeFileSync(join(dir, "panda.json"), "[]");
    await expect(createPandatailProject({ cwd: dir, css })).rejects.toThrow(
      /@panda config .*panda\.json: expected a Panda config object/,
    );
  }));

test.each([
  ["@panda surface raised { color: red; }", "Unknown @panda kind: surface"],
  [
    "@panda recipe card { @defaults { density: missing; } }",
    "Recipe card has no option density missing",
  ],
  [
    "@panda text-style title { @apply; }",
    "Expected @apply <utilities>; with no block",
  ],
  [
    "@panda layer-style surface { @apply flex { color: red; } }",
    "Expected @apply <utilities>; with no block",
  ],
  [
    "@panda recipe card { @defaults { @apply flex; } }",
    "Expected a recipe axis and value in @defaults",
  ],
  [
    "@panda layer-style surface { @apply --mixin; }",
    "@apply in @panda accepts Tailwind utilities, not mixins",
  ],
  [
    "@panda layer-style surface { color: red; } @panda layer-style surface.raised { color: blue; }",
    "a style cannot also be a group",
  ],
  [
    "@panda recipe card { @slot root {} @option density compact { @slot title {} } }",
    "Unknown recipe slot: title",
  ],
  [
    "@panda recipe card { @slot root {} @slot root { color: red; } }",
    "Duplicate recipe slot: root",
  ],
  [
    "@panda recipe card { @slot root {} padding: 1rem; }",
    "Expected @slot <name>",
  ],
  [
    "@media (hover: hover) { @panda text-style title { font-size: 1rem; } }",
    "@panda must be at the top level",
  ],
])("invalid CSS config is reported: %s", (input, reason) => {
  const file = join(cwd, "invalid.css");
  expect(() => scanCss({ css: input, base: cwd, file })).toThrow(reason);
  expect(() => scanCss({ css: input, base: cwd, file })).toThrow(`${file}:1:`);
});
