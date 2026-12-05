import { afterAll, describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import { build, createLogger, createServer, type HMRPayload } from "vite";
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
    plugin.configResolved({
      root: FIXTURE,
      command: "build",
      logger: createLogger("silent"),
    });
    const watched: string[] = [];
    await plugin.buildStart.call({
      addWatchFile: (f: string) => watched.push(f),
    });

    expect(existsSync(join(outdir, "css/index.js"))).toBe(true);
    expect(readFileSync(join(outdir, "styles.css"), "utf8")).toContain(
      ".bg_brand\\.500",
    );
    expect(watched.some((f) => f.endsWith("app.css"))).toBe(true);
    // option reached Panda's config
    const types = readFileSync(join(outdir, "types/jsx.d.ts"), "utf8");
    expect(types.length).toBeGreaterThan(0);
  });

  test("vite build checks references before writing artifacts; warnings stay nonfatal", async () => {
    const { cwd, design, stylesheet } = createFixture();
    writeFileSync(design, designCss("surface.razed"));
    const warnings: string[] = [];
    const logger = createLogger("silent");
    logger.warn = (message) => warnings.push(message);
    const options = {
      root: cwd,
      configFile: false as const,
      customLogger: logger,
      plugins: [pandatail({ css: "app.css" })],
      build: { write: false },
    };
    await expect(build(options)).rejects.toThrow(
      /design\.panda\.css:3:16: error \[panda-composition-reference\].*surface\.razed/,
    );
    expect(existsSync(join(cwd, "styled-system"))).toBe(false);

    writeFileSync(design, designCss("surface.raised"));
    await build(options);
    expect(readFileSync(stylesheet, "utf8")).toContain(".card");
    expect(
      warnings.filter((warning) => warning.includes("[tailwind-source]")),
    ).toHaveLength(1);
  });

  test("vite dev reports linked stylesheet errors and rebuilds after a fix", async () => {
    const { cwd, stylesheet } = createFixture("design");
    const pkg = realpathSync(mkdtempSync(join(out, "linked-design-")));
    const design = join(pkg, "design.panda.css");
    mkdirSync(join(cwd, "node_modules"));
    symlinkSync(pkg, join(cwd, "node_modules/design"), "junction");
    writeFileSync(
      join(pkg, "package.json"),
      '{"exports":{".":{"style":"./design.panda.css"}}}',
    );
    const messages: HMRPayload[] = [];
    writeFileSync(design, "@panda layer-style surface.raised {\n");
    const server = await createServer({
      root: cwd,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, watch: null, hmr: false },
      plugins: [
        pandatail({ css: "app.css", verbose: false }),
        {
          name: "record-overlay-messages",
          configureServer(server) {
            server.ws.send = (payload: HMRPayload | string) => {
              if (typeof payload !== "string") messages.push(payload);
            };
          },
        },
      ],
    });
    try {
      expect(
        messages.find((message) => message.type === "error"),
      ).toMatchObject({
        err: {
          plugin: "pandatail",
          id: design,
          message: expect.stringContaining("Unclosed block"),
        },
      });
      expect(existsSync(stylesheet)).toBe(false);
      const edit = async (value: string, type: HMRPayload["type"]) => {
        const start = messages.length;
        writeFileSync(design, value);
        server.watcher.emit("change", design);
        return waitForMessage(messages, start, type);
      };

      await edit(designCss("surface.raised"), "full-reload");
      const valid = readFileSync(stylesheet, "utf8");
      expect(valid).toContain("background-color: white");

      expect(
        await edit(designCss("surface.razed", "red"), "error"),
      ).toMatchObject({
        err: {
          plugin: "pandatail",
          id: design,
          loc: { file: design, line: 3 },
          message: expect.stringContaining("Unknown layerStyle: surface.razed"),
        },
      });
      expect(readFileSync(stylesheet, "utf8")).toBe(valid);

      await edit(designCss("surface.raised", "red"), "full-reload");
      expect(readFileSync(stylesheet, "utf8")).toContain(
        "background-color: red",
      );
    } finally {
      await server.close();
    }
  }, 10_000);
});

function createFixture(designImport = "./design.panda.css") {
  const cwd = realpathSync(mkdtempSync(join(out, "check-")));
  mkdirSync(join(cwd, "src"));
  writeFileSync(
    join(cwd, "index.html"),
    '<script type="module" src="/src/app.ts"></script>',
  );
  writeFileSync(
    join(cwd, "app.css"),
    `@reference "${designImport}"; @source inline("underline");`,
  );
  writeFileSync(
    join(cwd, "src/app.ts"),
    `
    import { card } from "../styled-system/recipes";
    document.body.className = card();
  `,
  );
  return {
    cwd,
    design: join(cwd, "design.panda.css"),
    stylesheet: join(cwd, "styled-system/styles.css"),
  };
}

function designCss(style: string, color = "white") {
  return `@panda layer-style surface.raised { background-color: ${color}; }\n@panda recipe card {\n  layer-style: ${style};\n}`;
}

async function waitForMessage(
  messages: HMRPayload[],
  start: number,
  type: HMRPayload["type"],
) {
  const deadline = Date.now() + 2_000;
  do {
    const message = messages.slice(start).find((item) => item.type === type);
    if (message) return message;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  throw new Error(
    `Vite did not send ${type}: ${JSON.stringify(messages.slice(start))}`,
  );
}
