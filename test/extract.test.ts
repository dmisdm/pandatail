import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTokens, extractTokensFromFile } from "../src/extract";
import { tailwindPreset } from "../src/preset";

const FIXTURE = join(import.meta.dir, "fixtures/basic.css");

describe("extractTokens", () => {
  test("projects @theme entries into Panda categories", async () => {
    const tokens = await extractTokensFromFile(FIXTURE);

    const brand500 = tokens.find((t) => t.cssVar === "--color-brand-500");
    expect(brand500).toBeDefined();
    expect(brand500!.category).toBe("colors");
    expect(brand500!.path).toEqual(["brand", "500"]);

    const gutter = tokens.find((t) => t.cssVar === "--spacing-gutter");
    expect(gutter!.category).toBe("spacing");
    expect(gutter!.path).toEqual(["gutter"]);

    const pill = tokens.find((t) => t.cssVar === "--radius-pill");
    expect(pill!.category).toBe("radii");
    expect(pill!.path).toEqual(["pill"]);

    const font = tokens.find((t) => t.cssVar === "--font-display");
    expect(font!.category).toBe("fonts");
    expect(font!.path).toEqual(["display"]);
  });

  test("inline css works without file", async () => {
    const tokens = await extractTokens({
      css: `@import "tailwindcss"; @theme { --color-x-1: #fff; }`,
    });
    expect(tokens.some((t) => t.cssVar === "--color-x-1")).toBe(true);
  });

  test("prefixed Tailwind themes keep Panda names and use emitted variable names", async () => {
    const css =
      '@import "tailwindcss" prefix(tw); @theme static { --color-panel: red; }';
    const tokens = await extractTokens({ css });
    expect(tokens).toContainEqual({
      category: "colors",
      path: ["panel"],
      cssVar: "--tw-color-panel",
      value: "var(--tw-color-panel)",
    });
    const preset = await tailwindPreset({ css });
    expect(preset.theme?.tokens?.spacing?.["4"]).toEqual({
      value: "calc(var(--tw-spacing) * 4)",
    });
  });

  test("loads style-only CSS exports and import-only plugins through Tailwind", async () => {
    const root = await mkdtemp(join(tmpdir(), "pandatail-css-"));
    try {
      const base = join(root, "src");
      const pkg = join(root, "node_modules", "design-tokens");
      await mkdir(base);
      await mkdir(join(pkg, "dist"), { recursive: true });
      await writeFile(
        join(pkg, "package.json"),
        JSON.stringify({
          exports: {
            ".": { style: "./dist/index.css" },
            "./plugin": { import: "./dist/plugin.mjs" },
          },
        }),
      );
      await writeFile(join(pkg, "dist/index.css"), '@import "./theme.css";');
      await writeFile(
        join(pkg, "dist/theme.css"),
        "@theme { --color-package: #123; }",
      );

      await writeFile(
        join(pkg, "dist/plugin.mjs"),
        'export default { handler() {}, config: { theme: { extend: { colors: { plugin: "#456" } } } } };',
      );

      const tokens = await extractTokens({
        css: '@import "design-tokens"; @plugin "design-tokens/plugin";',
        base,
      });
      expect(tokens.some((t) => t.cssVar === "--color-package")).toBe(true);
      expect(tokens.some((t) => t.cssVar === "--color-plugin")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("tailwindPreset", () => {
  test("builds a Panda preset with var() references", async () => {
    const preset = await tailwindPreset({ cssPath: FIXTURE });

    const colors = preset.theme?.tokens?.colors as
      Record<string, unknown> | undefined;
    expect(colors).toBeDefined();
    const brand = (colors as Record<string, Record<string, { value: string }>>)
      .brand;
    expect(brand?.["500"]?.value).toBe("var(--color-brand-500)");

    const radii = preset.theme?.tokens?.radii as Record<
      string,
      { value: string }
    >;
    expect(radii.pill?.value).toBe("var(--radius-pill)");
  });
});
