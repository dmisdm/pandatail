import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesignSystemSpec } from "@pandacss/compiler-shared";

function readMatches(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async (pattern: RegExp) => {
    for (;;) {
      const match = pattern.exec(buffer);
      if (match) {
        buffer = buffer.slice(match.index + match[0].length);
        return match;
      }
      const { done, value } = await reader.read();
      if (done)
        throw new Error(`Studio stream ended before ${pattern}: ${buffer}`);
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

function tokenValue(spec: string, token: string) {
  return (JSON.parse(spec) as DesignSystemSpec).values.find(
    (entry) => entry.token === token,
  )?.value;
}

test("studio serves live previews and usage from CSS, without a project Panda config", async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "pandatail-studio-test-")),
  );
  const theme = join(root, "theme.css");
  const design = join(root, "design.panda.css");
  const config = join(root, "design.json");
  const file = join(root, "ui", "card.tsx");
  const writeDesign = (description: string) =>
    writeFileSync(
      design,
      `
    @panda config "./design.json";
    @panda text-style title { font-size: 24px; }
    @panda layer-style surface.raised {
      @description "${description}";
      background-color: brand.500;
    }
    @panda recipe card {
      layer-style: surface.raised;
      @option density compact { padding: 0.75rem; }
      @defaults { density: compact; }
    }
  `,
    );
  const writeConfig = (color: string) =>
    writeFileSync(
      config,
      JSON.stringify({
        theme: {
          extend: { tokens: { colors: { outline: { value: color } } } },
        },
      }),
    );
  const writeTheme = (color: string) =>
    writeFileSync(
      theme,
      `
    @theme inline { --color-brand-500: var(--brand); }
    :root { --brand: ${color}; }
    .dark { --brand: white; }
  `,
    );
  const writeSource = (color: string) =>
    writeFileSync(
      file,
      `
    import { css } from "../styled-system/css";
    import { card } from "../styled-system/recipes";
    export const preview = css({ bg: "${color}", layerStyle: "surface.raised", textStyle: "title" });
    export const compactCard = card({ density: "compact" });
  `,
    );
  mkdirSync(join(root, "ui"));
  writeFileSync(
    join(root, "app.css"),
    '@import "./theme.css"; @reference "./design.panda.css"; @source "./ui"; @source not "./ui/skip.tsx";',
  );
  writeFileSync(
    join(root, "components.json"),
    JSON.stringify({ tailwind: { css: "app.css" } }),
  );
  writeFileSync(join(root, "ui", "skip.tsx"), "export const skip = 1;");
  writeFileSync(
    join(root, "overrides.mjs"),
    'export default { theme: { extend: { tokens: { colors: { accent: { value: "blue" } } } } } };',
  );
  writeTheme("red");
  writeDesign("Raised surface");
  writeConfig("gray");
  writeSource("brand.500");

  const proc = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      "studio",
      "--cwd",
      root,
      "--shadcn",
      "--config",
      "overrides.mjs",
      "--port",
      "0",
      "--no-open",
    ],
    { stdout: "pipe", stderr: "inherit", timeout: 8_000 },
  );
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]);
  try {
    const readOutput = readMatches(proc.stdout);
    const [url] = await readOutput(
      /http:\/\/localhost:\d+\/\?token=[\w-]+\r?\n/,
    );
    const page = await fetch(url, { signal });
    expect(await page.text()).toContain("https://studio.panda-css.com/view");
    expect((await fetch(new URL("/events", url), { signal })).status).toBe(401);

    const events = new URL(url);
    events.pathname = "/events";
    const response = await fetch(events, { signal });
    expect(response.status).toBe(200);
    const readEvent = readMatches(response.body!);
    const next = async () =>
      JSON.parse((await readEvent(/data: ([^\n]*)\n/))[1]!);
    const system = await next();
    expect(system.type).toBe("system");
    expect(tokenValue(system.spec, "colors.brand.500")).toBe("red");
    expect(tokenValue(system.spec, "colors.accent")).toBe("blue");
    expect(tokenValue(system.spec, "colors.outline")).toBe("gray");
    expect(JSON.parse(system.spec)).toMatchObject({
      textStyles: { title: {} },
      layerStyles: { "surface.raised": { description: "Raised surface" } },
      recipes: {
        card: {
          variants: { density: { values: ["compact"] } },
          defaultVariants: { density: "compact" },
        },
      },
    });
    const sources = await next();
    expect(sources.type).toBe("sources");
    expect(
      sources.files.map((source: { path: string }) => source.path),
    ).toEqual([file]);
    const usage = await next();
    expect(usage.type).toBe("report");
    const token = usage.report.facts.tokens.find(
      (entry: { path: string }) => entry.path === "colors.brand.500",
    );
    expect(usage.report.facts.tokenUsages).toContainEqual(
      expect.objectContaining({ tokenId: token.id }),
    );
    expect(usage.report.views.compositions.items).toContainEqual(
      expect.objectContaining({ name: "layerStyles.surface.raised", files: 1 }),
    );
    expect(usage.report.views.recipes.recipes).toContainEqual(
      expect.objectContaining({ name: "card", usedAs: { fn: 1, jsx: 0 } }),
    );

    writeSource("accent");
    const sourceChange = await next();
    expect(sourceChange).toMatchObject({ type: "source", path: file });
    expect(sourceChange.text).toContain('bg: "accent"');
    expect((await next()).type).toBe("report");

    writeTheme("green");
    async function nextSystem() {
      for (;;) {
        const event = await next();
        if (event.type === "system") return event.spec as string;
      }
    }
    expect(tokenValue(await nextSystem(), "colors.brand.500")).toBe("green");

    writeDesign("Elevated surface");
    expect(
      JSON.parse(await nextSystem()).layerStyles["surface.raised"].description,
    ).toBe("Elevated surface");

    writeConfig("purple");
    expect(tokenValue(await nextSystem(), "colors.outline")).toBe("purple");
    expect(readdirSync(root).sort()).toEqual([
      "app.css",
      "components.json",
      "design.json",
      "design.panda.css",
      "overrides.mjs",
      "theme.css",
      "ui",
    ]);
  } finally {
    abort.abort();
    proc.kill("SIGTERM");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
