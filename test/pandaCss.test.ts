import { expect, test } from "bun:test";
import { compile, optimize } from "@tailwindcss/node";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    "@panda text-style title { @apply font-bold; }",
    "Unsupported in @panda styles: @apply",
  ],
  [
    "@panda layer-style surface { color: red; } @panda layer-style surface.raised { color: blue; }",
    "a style cannot also be a group",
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
