import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  CompletionRequest,
  createProtocolConnection,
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
  type PublishDiagnosticsParams,
  type TextDocumentContentChangeEvent,
} from "vscode-languageserver/node.js";

type Client = ReturnType<typeof createProtocolConnection>;

async function withServer(
  flags: string[],
  run: (
    client: Client,
    latest: Map<string, PublishDiagnosticsParams>,
  ) => Promise<void>,
) {
  const child = spawn(
    process.execPath,
    [join(import.meta.dir, "../src/cli.ts"), "lsp", ...flags],
    {
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 6_000,
      killSignal: "SIGKILL",
    },
  );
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
        triggerCharacters: expect.arrayContaining(["@", " "]),
      },
      hoverProvider: true,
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
      await open(
        client,
        plain,
        '/* @panda */ @panda-other; .plain { content: "@panda";',
      );
      await open(client, panda, ".plain {");
      await client.sendRequest(HoverRequest.type, at(panda, 0, 0));
      expect(latest.has(plain)).toBe(false);
      expect(latest.get(panda)?.diagnostics[0]?.message).toContain(
        "Unclosed block",
      );

      await client.sendNotification(DidCloseTextDocumentNotification.type, {
        textDocument: { uri: panda },
      });
      expect(
        await client.sendRequest(HoverRequest.type, at(panda, 0, 0)),
      ).toBeNull();
      expect(latest.get(panda)?.diagnostics).toEqual([]);
    }),
  10_000,
);

test(
  "--stdio completes and documents only top-level @panda syntax",
  () =>
    withServer(["--stdio"], async (client) => {
      const uri = "file:///editor/theme.css";
      await open(client, uri, "@pan");
      expect(
        await client.sendRequest(CompletionRequest.type, at(uri, 0, 3)),
      ).toEqual([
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
      const items = await client.sendRequest(
        CompletionRequest.type,
        at(uri, 0, 7),
      );
      expect(
        Array.isArray(items) ? items.map(({ label }) => label) : items,
      ).toEqual([
        "text-style",
        "layer-style",
        "animation-style",
        "recipe",
        "config",
      ]);
      expect(
        await client.sendRequest(CompletionRequest.type, at(uri, 1, 4)),
      ).toEqual([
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
      expect(
        await client.sendRequest(CompletionRequest.type, at(uri, 3, 7)),
      ).toEqual([]);
      expect(
        await client.sendRequest(CompletionRequest.type, at(uri, 4, 17)),
      ).toEqual([]);
      expect(
        await client.sendRequest(HoverRequest.type, at(uri, 2, 10)),
      ).toMatchObject({
        range: {
          start: { line: 2, character: 7 },
          end: { line: 2, character: 13 },
        },
        contents: {
          kind: MarkupKind.Markdown,
          value: expect.stringContaining("@option <axis> <value>"),
        },
      });
    }),
  10_000,
);
