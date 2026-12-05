import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CompletionItemKind,
  CompletionRequest,
  createProtocolConnection,
  DefinitionRequest,
  DiagnosticSeverity,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  ExitNotification,
  HoverRequest,
  InitializedNotification,
  InitializeRequest,
  MarkupKind,
  PositionEncodingKind,
  PublishDiagnosticsNotification,
  ShutdownRequest,
  TextDocumentSyncKind,
  type CompletionItem,
  type PublishDiagnosticsParams,
  type TextDocumentContentChangeEvent,
} from "vscode-languageserver/node.js";

type Client = ReturnType<typeof createProtocolConnection>;

async function withServer(
  flags: string[],
  run: (client: Client, latest: Map<string, PublishDiagnosticsParams>) => Promise<void>,
) {
  const child = spawn(process.execPath, [join(import.meta.dir, "../src/cli.ts"), "lsp", ...flags], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 6_000,
    killSignal: "SIGKILL",
  });
  const client = createProtocolConnection(child.stdout, child.stdin);
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => client.dispose());
    child.once("close", (code) => {
      client.dispose();
      resolve(code);
    });
  });
  const latest = new Map<string, PublishDiagnosticsParams>();
  client.onNotification(PublishDiagnosticsNotification.type, (params) => {
    latest.set(params.uri, params);
  });
  client.listen();
  try {
    const { capabilities } = await client.sendRequest(InitializeRequest.type, {
      processId: null,
      rootUri: null,
      capabilities: {
        textDocument: {
          hover: { contentFormat: [MarkupKind.Markdown] },
          completion: {
            completionItem: { documentationFormat: [MarkupKind.Markdown] },
          },
          publishDiagnostics: { versionSupport: true },
        },
      },
    });
    expect(capabilities).toMatchObject({
      positionEncoding: PositionEncodingKind.UTF16,
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
      },
      completionProvider: {
        triggerCharacters: expect.arrayContaining(["@", " ", ":", "(", "-"]),
      },
      hoverProvider: true,
      definitionProvider: true,
    });
    await client.sendNotification(InitializedNotification.type, {});
    await run(client, latest);
    await client.sendRequest(ShutdownRequest.type);
    await client.sendNotification(ExitNotification.type);
    expect(await exited).toBe(0);
  } finally {
    client.dispose();
    child.kill("SIGKILL");
    await exited;
  }
}

function open(client: Client, uri: string, text: string) {
  return client.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: { uri, version: 1, languageId: "css", text },
  });
}

function change(
  client: Client,
  uri: string,
  version: number,
  edit: TextDocumentContentChangeEvent,
) {
  return client.sendNotification(DidChangeTextDocumentNotification.type, {
    textDocument: { uri, version },
    contentChanges: [edit],
  });
}

function at(uri: string, line: number, character: number) {
  return { textDocument: { uri }, position: { line, character } };
}

async function completionItems(
  client: Client,
  uri: string,
  line: number,
  character: number,
): Promise<CompletionItem[]> {
  const result = await client.sendRequest(CompletionRequest.type, at(uri, line, character));
  return Array.isArray(result) ? result : (result?.items ?? []);
}

async function waitForDiagnostics(
  latest: Map<string, PublishDiagnosticsParams>,
  uri: string,
  count: number,
  version: number,
) {
  const deadline = Date.now() + 2000;
  do {
    const result = latest.get(uri);
    if (result?.version === version && result.diagnostics.length === count)
      return result.diagnostics;
    await Bun.sleep(15);
  } while (Date.now() < deadline);
  throw new Error(
    `Expected ${count} diagnostics in ${uri} version ${version}, received ${JSON.stringify(latest.get(uri))}`,
  );
}

test(
  "stdio needs no flag and reports only Pandatail buffer diagnostics",
  () =>
    withServer([], async (client, latest) => {
      const uri = "untitled:Untitled-1";
      const prefix = "/* 💡 */ ";
      await open(
        client,
        uri,
        [
          '@import "./missing.css"; @reference "./missing-reference.css";',
          `${prefix}@panda bogus title {`,
          "  font-size: 1rem;",
          "}",
          '@panda config "./missing.json";',
        ].join("\r\n"),
      );

      // The server processes buffer notifications synchronously, before this response.
      await client.sendRequest(HoverRequest.type, at(uri, 4, 10));
      expect(latest.get(uri)).toEqual({
        uri,
        version: 1,
        diagnostics: [
          {
            source: "pandatail",
            severity: DiagnosticSeverity.Error,
            code: expect.any(String),
            message: "Unknown @panda kind: bogus",
            range: {
              start: { line: 1, character: prefix.length + "@panda ".length },
              end: {
                line: 1,
                character: prefix.length + "@panda bogus".length,
              },
            },
          },
        ],
      });

      await change(client, uri, 2, {
        range: {
          start: { line: 1, character: prefix.length + "@panda ".length },
          end: { line: 1, character: prefix.length + "@panda bogus".length },
        },
        text: "text-style",
      });
      await client.sendRequest(HoverRequest.type, at(uri, 4, 10));
      expect(latest.get(uri)).toEqual({ uri, version: 2, diagnostics: [] });

      await change(client, uri, 3, {
        text: "@panda recipe card { @defaults { density: missing; } }",
      });
      await client.sendRequest(HoverRequest.type, at(uri, 0, 10));
      expect(latest.get(uri)?.diagnostics[0]?.message).toContain(
        "Recipe card has no option density missing",
      );

      await change(client, uri, 4, { text: ".plain {" });
      await client.sendRequest(HoverRequest.type, at(uri, 0, 0));
      expect(latest.get(uri)).toEqual({ uri, version: 4, diagnostics: [] });

      const plain = "file:///editor/plain.css";
      const panda = "file:///editor/design.panda.css";
      await open(client, plain, '/* @panda */ @panda-other; .plain { content: "@panda";');
      await open(client, panda, ".plain {");
      await client.sendRequest(HoverRequest.type, at(panda, 0, 0));
      expect(latest.has(plain)).toBe(false);
      expect(latest.get(panda)?.diagnostics[0]?.message).toContain("Unclosed block");

      await client.sendNotification(DidCloseTextDocumentNotification.type, {
        textDocument: { uri: panda },
      });
      expect(await client.sendRequest(HoverRequest.type, at(panda, 0, 0))).toBeNull();
      expect(latest.get(panda)?.diagnostics).toEqual([]);
    }),
  10_000,
);

test(
  "--stdio completes and documents top-level @panda syntax",
  () =>
    withServer(["--stdio"], async (client) => {
      const uri = "file:///editor/theme.css";
      await open(client, uri, "@pan");
      expect(await client.sendRequest(CompletionRequest.type, at(uri, 0, 3))).toEqual([
        expect.objectContaining({
          label: "@panda",
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 4 },
            },
            newText: "@panda",
          },
        }),
      ]);

      await change(client, uri, 2, {
        text: "@panda \n  layer-stly surface { }\n@panda recipe card { }\n/* @pan */\n@media all { @pan }",
      });
      const items = await client.sendRequest(CompletionRequest.type, at(uri, 0, 7));
      expect(Array.isArray(items) ? items.map(({ label }) => label) : items).toEqual([
        "text-style",
        "layer-style",
        "animation-style",
        "recipe",
        "config",
      ]);
      expect(await client.sendRequest(CompletionRequest.type, at(uri, 1, 4))).toEqual([
        expect.objectContaining({
          label: "layer-style",
          textEdit: {
            range: {
              start: { line: 1, character: 2 },
              end: { line: 1, character: 12 },
            },
            newText: "layer-style",
          },
        }),
      ]);
      expect(await client.sendRequest(CompletionRequest.type, at(uri, 3, 7))).toEqual([]);
      expect(await client.sendRequest(CompletionRequest.type, at(uri, 4, 17))).toEqual([]);
      expect(await client.sendRequest(HoverRequest.type, at(uri, 2, 10))).toMatchObject({
        range: {
          start: { line: 2, character: 7 },
          end: { line: 2, character: 13 },
        },
        contents: {
          kind: MarkupKind.Markdown,
          value: expect.stringContaining('card({ density: "compact" })'),
        },
      });
    }),
  10_000,
);

test(
  "the companion completes, documents and lints declarations in Panda blocks",
  () =>
    withServer([], async (client, latest) => {
      const uri = "file:///editor/design-system/style.css";
      const lines = [
        "@panda text-style title {",
        '  @description "Used for headings";',
        "  font-size: 1rem;",
        "  font-szie: title;",
        "  @media (width > 30rem) { display: fl; }",
        "}",
        "@panda recipe card {",
        "  @option density compact {",
        "    text-style: title;",
        '    &::before { content: "@description"; }',
        "  }",
        "  @defaults { density: compact; }",
        "}",
        ".outside { font-szie: 1rem; }",
      ];
      await open(client, uri, lines.join("\n"));
      const complete = (line: number, column: number) =>
        client.sendRequest(CompletionRequest.type, at(uri, line, column));
      const hover = (line: number, column: number) =>
        client.sendRequest(HoverRequest.type, at(uri, line, column));

      expect(await complete(2, 7)).toContainEqual(
        expect.objectContaining({
          label: "font-size",
          kind: CompletionItemKind.Property,
          textEdit: {
            range: {
              start: { line: 2, character: 2 },
              end: { line: 2, character: 11 },
            },
            newText: "font-size",
          },
        }),
      );
      expect(await hover(2, 6)).toMatchObject({
        contents: { value: expect.stringContaining("font-size") },
      });
      expect(await complete(4, lines[4]!.indexOf("fl") + 2)).toContainEqual(
        expect.objectContaining({
          label: "flex",
          kind: CompletionItemKind.Value,
        }),
      );
      expect(await complete(1, 6)).toEqual([
        expect.objectContaining({
          label: "@description",
          documentation: {
            kind: MarkupKind.Markdown,
            value: expect.stringContaining("Use a single quoted string"),
          },
        }),
      ]);
      expect(await hover(1, 7)).toMatchObject({
        contents: { value: expect.stringContaining("Full @panda reference") },
      });
      expect(await complete(7, 5)).toEqual([expect.objectContaining({ label: "@option" })]);
      expect(await complete(11, 6)).toEqual([expect.objectContaining({ label: "@defaults" })]);
      expect(await complete(11, lines[11]!.indexOf("density") + 1)).toEqual([]);
      expect(await hover(8, 8)).toMatchObject({
        contents: { value: expect.stringContaining("heading.DEFAULT") },
      });
      expect(await complete(9, lines[9]!.indexOf("@description") + 2)).toEqual([]);
      expect(await complete(13, lines[13]!.indexOf("font-") + 5)).toEqual([]);
      expect(latest.get(uri)?.diagnostics).toEqual([
        expect.objectContaining({
          code: "panda-unknown-property",
          severity: DiagnosticSeverity.Warning,
          range: {
            start: { line: 3, character: 2 },
            end: { line: 3, character: 11 },
          },
        }),
      ]);

      await change(client, uri, 2, {
        text: "@panda layer-style surface {\n  box-sh",
      });
      expect(await complete(1, 8)).toContainEqual(expect.objectContaining({ label: "box-shadow" }));
      const nestedOption = "@panda recipe card { @option size sm { @de";
      await change(client, uri, 3, { text: nestedOption });
      expect(await complete(0, nestedOption.length)).toEqual([]);
    }),
  10_000,
);

test("go-to-definition resolves CSS exports and returns the workspace source URI", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-lsp-")));
  try {
    const pkg = join(root, "packages", "design-system");
    const modules = join(root, "node_modules", "@test");
    const src = join(root, "apps", "consumer", "src");
    for (const dir of [pkg, modules, src]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "@test/design-system",
        exports: {
          ".": { style: "./style.css", default: "./index.js" },
          "./style.css": "./style.css",
          "./js": "./index.js",
        },
      }),
    );
    const style = join(pkg, "style.css");
    const local = join(src, "local.css");
    writeFileSync(style, "@theme { --color-panel: red; }");
    writeFileSync(local, ".local {}");
    writeFileSync(join(pkg, "index.js"), "export {};");
    symlinkSync(pkg, join(modules, "design-system"), "junction");

    await withServer([], async (client) => {
      const uri = pathToFileURL(join(src, "app.css")).href;
      await open(
        client,
        uri,
        [
          '@import "@test/design-system/style.css" layer(theme);',
          "@reference /* design tokens */",
          "  '@test/design-system';",
          '@import url("./local.css");',
          '@import "@test/design-system/js";',
          '@import "https://example.com/not-local.css";',
          '/* @import "@test/design-system/style.css"; */',
          ".invalid {",
        ].join("\n"),
      );
      const definition = (line: number, column: number) =>
        client.sendRequest(DefinitionRequest.type, at(uri, line, column));
      expect(await definition(0, 24)).toMatchObject({
        uri: pathToFileURL(style).href,
      });
      expect(await definition(2, 13)).toMatchObject({
        uri: pathToFileURL(style).href,
      });
      expect(await definition(3, 20)).toMatchObject({
        uri: pathToFileURL(local).href,
      });
      expect(await definition(4, 24)).toBeNull();
      expect(await definition(5, 24)).toBeNull();
      expect(await definition(6, 24)).toBeNull();
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);

test("Panda references navigate to source tokens, utilities and compositions across open CSS files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-symbols-")));
  try {
    const packageRoot = join(root, "design-system");
    const modules = join(root, "node_modules", "@test");
    mkdirSync(packageRoot);
    mkdirSync(modules, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), '{"exports":{"./style.css":"./style.css"}}');
    symlinkSync(packageRoot, join(modules, "design-system"), "junction");
    const tokens = join(packageRoot, "style.css");
    const recipe = join(root, "card.panda.css");
    const entry = join(root, "app.css");
    writeFileSync(tokens, "/* The definitions are unsaved. */");
    writeFileSync(recipe, "");
    const tokensUri = pathToFileURL(tokens).href;
    const recipeUri = pathToFileURL(recipe).href;
    const entryUri = pathToFileURL(entry).href;
    const tokenLines = [
      "@theme static inline {",
      "  --text-title: var(--fluid-title);",
      "  --text-title--line-height: 1.25;",
      "  --font-weight-semibold: 600;",
      "  --color-panel: red;",
      "}",
      ":root { --fluid-title: 1.25rem; }",
      "@utility custom-title { font-weight: 500; }",
      "@panda text-style heading.DEFAULT { font-weight: 700; }",
      '@plugin "./not-loaded.cjs";',
    ];
    const recipeLines = [
      "@panda recipe card {",
      "  @apply text-title font-semibold;",
      "  @apply hover:bg-panel/80! custom-title;",
      "  font-size: title;",
      "  color: token(colors.panel, red);",
      "  text-style: heading;",
      '  &::before { content: "var(--fluid-title)"; }',
      "}",
    ];
    await withServer([], async (client) => {
      await open(client, tokensUri, tokenLines.join("\n"));
      await open(client, recipeUri, recipeLines.join("\n"));
      await open(
        client,
        entryUri,
        [
          '@import "@test/design-system/style.css";',
          '@reference "./card.panda.css";',
          "@theme { --color-panel: blue; }",
        ].join("\n"),
      );
      const definition = (line: number, name: string) =>
        client.sendRequest(
          DefinitionRequest.type,
          at(recipeUri, line, recipeLines[line]!.indexOf(name) + 1),
        );
      const pointsTo = (uri: string, line: number, character: number) => ({
        uri,
        range: { start: { line, character } },
      });
      expect(await definition(1, "text-title")).toMatchObject(pointsTo(tokensUri, 1, 2));
      expect(await definition(1, "font-semibold")).toMatchObject(pointsTo(tokensUri, 3, 2));
      expect(await definition(2, "bg-panel")).toMatchObject(pointsTo(entryUri, 2, 9));
      expect(await definition(2, "custom-title")).toMatchObject(pointsTo(tokensUri, 7, 9));
      expect(await definition(3, "title")).toMatchObject(pointsTo(tokensUri, 1, 2));
      expect(await definition(4, "colors.panel")).toMatchObject(pointsTo(entryUri, 2, 9));
      expect(await definition(5, "heading")).toMatchObject(pointsTo(tokensUri, 8, 18));
      expect(await definition(6, "--fluid-title")).toBeNull();
      expect(await client.sendRequest(DefinitionRequest.type, at(tokensUri, 1, 27))).toMatchObject(
        pointsTo(tokensUri, 6, 8),
      );
      expect(await client.sendRequest(CompletionRequest.type, at(recipeUri, 1, 5))).toContainEqual(
        expect.objectContaining({
          label: "@apply",
          documentation: expect.objectContaining({
            value: expect.stringContaining("--text-title--line-height"),
          }),
        }),
      );
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);

test("the companion suggests and checks workspace theme utilities in unsaved Panda styles", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-live-theme-")));
  try {
    const pkg = join(root, "design-system");
    const scope = join(root, "node_modules", "@test");
    const file = join(pkg, "theme.css");
    mkdirSync(pkg);
    mkdirSync(scope, { recursive: true });
    symlinkSync(pkg, join(scope, "theme"), "junction");
    writeFileSync(join(pkg, "package.json"), '{"exports":{"./style.css":"./theme.css"}}');
    writeFileSync(file, "@theme { --color-disk: tomato; }");
    const themeUri = pathToFileURL(file).href;
    const entryUri = pathToFileURL(join(root, "app.css")).href;
    const uri = pathToFileURL(join(root, "card.panda.css")).href;
    const theme = [
      "@theme static inline { --color-surface-1: var(--card-surface); --color-surface-2: blue; }",
      ":root { --card-surface: white; }",
      "@utility panel-title { @apply bg-surface-2; }",
      "@panda text-style heading { font-size: 16px; }",
    ].join("\n");
    const lines = [
      "@panda recipe card {",
      "  @option density compact {",
      "    &:hover { @apply flex hover:bg-surfce-1/80! panel-title; }",
      "    color: token(colors.surfce.1);",
      "    text-style: heading-missing;",
      "    background-color: var(--ca, white);",
      "    border-color: token(colors.optional, blue);",
      "  }",
      "}",
    ];
    await withServer([], async (client, latest) => {
      await open(client, themeUri, theme);
      await open(
        client,
        entryUri,
        '@import "@test/theme/style.css"; @reference "./card.panda.css";',
      );
      await open(client, uri, lines.join("\n"));
      const column = (line: number, part: string) => lines[line]!.indexOf(part) + part.length;
      const range = (line: number, word: string) => ({
        start: { line, character: column(line, word) - word.length },
        end: { line, character: column(line, word) },
      });
      const utilities = await completionItems(client, uri, 2, column(2, "hover:bg-surf"));
      expect(utilities).toContainEqual(
        expect.objectContaining({
          label: "hover:bg-surface-1/80!",
          textEdit: {
            range: range(2, "hover:bg-surfce-1/80!"),
            newText: "hover:bg-surface-1/80!",
          },
        }),
      );
      expect(await completionItems(client, uri, 2, column(2, "panel-tit"))).toContainEqual(
        expect.objectContaining({ label: "panel-title" }),
      );
      expect(await completionItems(client, uri, 3, column(3, "colors.surf"))).toContainEqual(
        expect.objectContaining({
          label: "colors.surface.1",
          textEdit: {
            range: range(3, "colors.surfce.1"),
            newText: "colors.surface.1",
          },
        }),
      );
      expect(await completionItems(client, uri, 4, column(4, "heading"))).toContainEqual(
        expect.objectContaining({ label: "heading" }),
      );
      expect(await completionItems(client, uri, 5, column(5, "--ca"))).toContainEqual(
        expect.objectContaining({ label: "--card-surface" }),
      );
      const diagnostics = await waitForDiagnostics(latest, uri, 3, 1);
      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "panda-apply",
          severity: DiagnosticSeverity.Error,
          range: range(2, "hover:bg-surfce-1/80!"),
        }),
        expect.objectContaining({
          code: "panda-token-reference",
          severity: DiagnosticSeverity.Warning,
          range: range(3, "colors.surfce.1"),
        }),
        expect.objectContaining({
          code: "panda-composition-reference",
          range: range(4, "heading-missing"),
        }),
      ]);

      await change(client, uri, 2, {
        text: lines
          .join("\n")
          .replaceAll("surfce", "surface")
          .replace("heading-missing", "heading"),
      });
      // Renaming a theme definition rechecks dependent buffers at their current versions.
      await change(client, themeUri, 2, {
        text: theme.replace("--color-surface-1", "--color-surface-renamed"),
      });
      const renamed = await waitForDiagnostics(latest, uri, 2, 2);
      expect(renamed.map(({ code }) => code)).toEqual(["panda-apply", "panda-token-reference"]);
      expect(await completionItems(client, uri, 2, column(2, "hover:bg-surf"))).toContainEqual(
        expect.objectContaining({ label: "hover:bg-surface-renamed/80!" }),
      );
      await change(client, themeUri, 3, { text: theme });
      expect(await waitForDiagnostics(latest, uri, 0, 2)).toEqual([]);
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);

test(
  "offers utilities in unfinished @apply statements without guessing from a partial theme",
  () =>
    withServer([], async (client, latest) => {
      const uri = "file:///editor/partial.panda.css";
      const setup = '@plugin "./not-loaded.js"; @theme { --color-panel: red; }';
      const body = "@panda text-style heading { @apply bg-pa";
      await open(client, uri, `${setup}\n${body}`);
      expect(await completionItems(client, uri, 1, body.length)).toContainEqual(
        expect.objectContaining({ label: "bg-panel" }),
      );
      await change(client, uri, 2, {
        text: `${setup}\n@panda text-style heading { @apply plugin-utility; }`,
      });
      await Bun.sleep(250);
      expect(latest.get(uri)).toEqual({ uri, version: 2, diagnostics: [] });
    }),
  10_000,
);
