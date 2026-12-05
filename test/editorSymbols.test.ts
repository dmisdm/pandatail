import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadStyleEnvironment, type OpenStylesheet } from "../src/editorSymbols";

function sheet(file: string, css: string): OpenStylesheet {
  return { file, uri: pathToFileURL(file).href, css };
}

const local = join(import.meta.dir, "editor.panda.css");

test("uses Tailwind's resolved theme, prefix, utilities and variants without applying Panda bodies", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @import "tailwindcss" prefix(tw);
    @theme static inline {
      --color-panel: var(--panel);
      --color-brand-500: blue;
      --color-amber-*: initial;
    }
    @theme default { --color-brand-500: red; }
    :root { --panel: rebeccapurple; }
    @utility panel-title { @apply tw:bg-panel; }
    @custom-variant panel-active {
      &[data-panel] { @slot; }
    }
    @panda text-style heading.DEFAULT { @apply not-a-utility; }
    @panda recipe card {
      @option size sm {
        &:hover { @apply tw:unknown-candidate; }
      }
    }
    .other { @apply also-unknown; }
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(true);
  expect(env?.pandaConfig).toBe(false);
  expect(env?.tokens).toEqual(
    expect.arrayContaining([
      "colors.panel",
      "colors.blue.500",
      "colors.brand.500",
      "spacing.0.5",
      "sizes.4",
      "radii.full",
    ]),
  );
  expect(env?.tokens).not.toContain("colors.amber.500");
  expect(env?.variables).toEqual(
    expect.arrayContaining(["--panel", "--tw-color-panel", "--tw-color-blue-500", "--tw-spacing"]),
  );
  expect(env?.variables).not.toContain("--color-panel");
  expect(env?.variables).not.toContain("--tw-color-amber-500");
  expect(env?.variables).not.toContain("--tw-spacing-0_5");
  expect(env?.compositions).toEqual(["textStyles.heading"]);
  const ds = env?.designSystem;
  expect(ds?.theme.resolveValue("brand-500", ["--color"])).toBe("blue");
  expect(ds?.getClassList().map(([name]) => name)).toContain("panel-title");
  const candidates = ds?.candidatesToCss([
    "tw:panel-active:panel-title",
    "tw:bg-amber-500",
    "tw:unknown-candidate",
  ]);
  expect(candidates?.[0]).toContain("[data-panel]");
  expect(candidates?.[0]).toContain("background-color: var(--panel)");
  expect(candidates?.slice(1)).toEqual([null, null]);
});

test("uses the open importing entry and linked package overlays for an unfinished Panda file", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pandatail-editor-")));
  try {
    const pkg = join(root, "design-system");
    const modules = join(root, "node_modules");
    const link = join(modules, "design-system");
    await mkdir(pkg);
    await mkdir(modules);
    await symlink(pkg, link, "junction");
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({
        exports: { ".": { style: "./style.css", default: "./index.js" } },
      }),
    );
    await writeFile(join(pkg, "index.js"), 'throw new Error("Not a stylesheet");');
    await writeFile(join(pkg, "style.css"), '@import "./tokens.css";');
    await writeFile(join(pkg, "tokens.css"), "@theme { --color-disk: red; }");

    const origin = sheet(
      join(root, "card.panda.css"),
      `
      @panda recipe card { @option size sm { @media (width > 30rem) { @apply bg-pa
    `,
    );
    const env = await loadStyleEnvironment(origin, [
      sheet(join(root, "unrelated.css"), "@theme { --color-unrelated: red; }"),
      sheet(
        join(root, "app.css"),
        `
        @reference /* styles */ "design-system";
        @import "./card.panda.css";
        @theme { --color-app: blue; }
      `,
      ),
      sheet(
        join(link, "tokens.css"),
        `
        @theme { --color-panel: rebeccapurple; }
        @utility panel-tile { background: var(--color-panel); }
        :root { --panel-tone: rebeccapurple; }
        @panda layer-style tile { @apply panel-tile; }
      `,
      ),
    ]);

    expect(env?.tokens).toContain("colors.panel");
    expect(env?.tokens).toContain("colors.app");
    expect(env?.tokens).not.toContain("colors.disk");
    expect(env?.tokens).not.toContain("colors.unrelated");
    expect(env?.variables).toContain("--panel-tone");
    expect(env?.compositions).toEqual(["layerStyles.tile"]);
    expect(env?.designSystem?.getClassList().map(([name]) => name)).toEqual(
      expect.arrayContaining(["bg-panel", "panel-tile"]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lists theme utilities while a nested Panda apply is unfinished", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @theme { --color-panel: red; }
    @panda recipe card { @option size sm { &:hover { @apply bg-pa
  `,
    ),
    [],
  );

  expect(env?.designSystem?.getClassList().map(([name]) => name)).toContain("bg-panel");
});

test("recovers themes around an unfinished function in a closed Panda block", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @theme { --color-first: red; }
    @panda layer-style panel { &::before { content: "}"; color: token(colors.pa; } }
    @theme { --color-panel: blue; }
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(true);
  expect(env?.compositions).toEqual(["layerStyles.panel"]);
  expect(env?.tokens).toEqual(expect.arrayContaining(["colors.first", "colors.panel"]));
  expect(env?.designSystem?.getClassList().map(([name]) => name)).toContain("bg-panel");
});

test("keeps usable theme entries when a non-Panda block is unfinished", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @theme { --color-panel: red; --color-typing: var(
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(false);
  expect(env?.tokens).toContain("colors.panel");
  expect(env?.tokens).not.toContain("colors.typing");
  expect(env?.designSystem?.getClassList().map(([name]) => name)).toContain("bg-panel");
});

test.each([
  '@import "./missing-editor-theme.css";',
  '@reference "https://example.invalid/theme.css";',
  '@plugin "./missing-editor-plugin.js";',
  '@config "./missing-editor-config.js";',
])("keeps CSS suggestions but does not claim completeness with %s", async (directive) => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    ${directive}
    @theme { --color-panel: red; }
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(false);
  expect(env?.pandaConfig).toBe(false);
  expect(env?.designSystem?.candidatesToCss(["bg-panel"])[0]).toContain("--color-panel");
});

test("reports an unloaded Panda config separately from a complete Tailwind model", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @panda config "./missing-panda.json";
    @theme { --color-panel: red; }
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(true);
  expect(env?.pandaConfig).toBe(true);
  expect(env?.tokens).toContain("colors.panel");
});

test("skips cyclic imports while preserving non-cyclic theme and composition symbols", async () => {
  const entry = sheet(
    local,
    `
    @import "./editor-linked.css";
    @theme { --color-panel: red; }
  `,
  );
  const env = await loadStyleEnvironment(entry, [
    sheet(
      join(import.meta.dir, "editor-linked.css"),
      `
    @reference "./editor.panda.css";
    @panda text-style heading { font-weight: bold; }
  `,
    ),
  ]);

  expect(env?.complete).toBe(false);
  expect(env?.designSystem?.candidatesToCss(["bg-panel"])[0]).toContain("--color-panel");
  expect(env?.compositions).toEqual(["textStyles.heading"]);
});

test("does not treat a rejected Tailwind model as complete", async () => {
  const env = await loadStyleEnvironment(
    sheet(
      local,
      `
    @theme { color: red; }
    :root { --panel: red; }
    @panda animation-style fade { opacity: 0; }
  `,
    ),
    [],
  );

  expect(env?.complete).toBe(false);
  expect(env?.designSystem).toBeUndefined();
  expect(env?.variables).toEqual(["--panel"]);
  expect(env?.compositions).toEqual(["animationStyles.fade"]);
});
