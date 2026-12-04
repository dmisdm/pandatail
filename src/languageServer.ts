import type {
  Diagnostic as PandaDiagnostic,
  SourceLocation,
} from "@pandacss/compiler-shared";
import { fileURLToPath } from "node:url";
import {
  CompletionItemKind,
  createConnection,
  DiagnosticSeverity,
  MarkupKind,
  PositionEncodingKind,
  TextDocuments,
  TextDocumentSyncKind,
  type CompletionItem,
  type Diagnostic,
  type Hover,
  type Position,
} from "vscode-languageserver/node.js";
import { TextDocument } from "vscode-languageserver-textdocument";
import { checkPandaDocument } from "./check";
import type { PandaKind } from "./pandaCss";

const directive = {
  label: "@panda",
  detail: "@panda <kind> …",
  documentation:
    "A top-level Pandatail directive. Define a style or recipe, or reference a JSON config.",
};

const keywords = Object.entries({
  "text-style": "Define reusable typography. Use dotted names to group styles.",
  "layer-style":
    "Define reusable visual styles such as a surface. Use dotted names to group styles.",
  "animation-style":
    "Define reusable animation styles. Use dotted names to group styles.",
  recipe:
    "Define base styles and variants with `@option <axis> <value> { … }` and `@defaults { axis: value; }`.",
  config:
    "Reference one JSON config relative to the declaring stylesheet. The language server does not load it.",
} satisfies Record<PandaKind, string>).map(([label, documentation]) => ({
  label,
  documentation,
  detail:
    label === "config"
      ? '@panda config "./panda.json";'
      : `@panda ${label} <name> { … }`,
}));

const severity = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  info: DiagnosticSeverity.Information,
};

export function runLanguageServer(): void {
  const connection = createConnection(process.stdin, process.stdout);
  const documents = new TextDocuments(TextDocument);
  const withDiagnostics = new Set<string>();
  let hoverFormat: MarkupKind = MarkupKind.PlainText;

  connection.onInitialize(({ capabilities }) => {
    hoverFormat =
      capabilities.textDocument?.hover?.contentFormat?.[0] ??
      MarkupKind.PlainText;
    return {
      serverInfo: { name: "Pandatail" },
      capabilities: {
        positionEncoding: PositionEncodingKind.UTF16,
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
        },
        completionProvider: { triggerCharacters: ["@", " "] },
        hoverProvider: true,
      },
    };
  });

  documents.onDidChangeContent(({ document }) => {
    const { uri, version } = document;
    const file = cssFile(document);
    const css = document.getText();
    const eligible =
      file !== undefined &&
      (/\.panda\.css$/i.test(file) || hasPandaDirective(css));
    if (!eligible && !withDiagnostics.has(uri)) return;

    const diagnostics = eligible
      ? checkPandaDocument(css, file).map((diagnostic) =>
          toDiagnostic(document, diagnostic),
        )
      : [];
    if (diagnostics.length) withDiagnostics.add(uri);
    else withDiagnostics.delete(uri);
    void connection.sendDiagnostics({ uri, version, diagnostics });
  });

  documents.onDidClose(({ document: { uri } }) => {
    if (withDiagnostics.delete(uri)) {
      void connection.sendDiagnostics({ uri, diagnostics: [] });
    }
  });

  connection.onCompletion(({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    return document && cssFile(document) !== undefined
      ? complete(document, position)
      : [];
  });

  connection.onHover(({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    return document && cssFile(document) !== undefined
      ? hover(document, position, hoverFormat)
      : null;
  });

  documents.listen(connection);
  connection.listen();
}

function cssFile(document: TextDocument): string | undefined {
  let file = document.uri;
  try {
    const uri = new URL(file);
    file =
      uri.protocol === "file:"
        ? fileURLToPath(uri)
        : decodeURIComponent(uri.pathname);
  } catch {
    // Non-file editor buffers can still be identified by their language ID.
  }
  if (document.languageId === "css" || /\.css$/i.test(file)) return file;
}

function toDiagnostic(
  document: TextDocument,
  diagnostic: PandaDiagnostic,
): Diagnostic {
  const offsetAt = ({ line, column }: SourceLocation) =>
    document.offsetAt({ line: line - 1, character: column - 1 });
  const { location } = diagnostic;
  const start = location ? offsetAt(location.start) : 0;
  let end = location ? offsetAt(location.end) : start;
  if (end <= start) {
    const text = document.getText();
    const wide =
      (text.codePointAt(start) ?? 0) > 0xffff || text.startsWith("\r\n", start);
    end = start + (wide ? 2 : 1);
  }
  return {
    range: rangeAt(document, start, end),
    source: "pandatail",
    severity: severity[diagnostic.severity],
    code: diagnostic.code,
    message: diagnostic.message,
  };
}

function rangeAt(document: TextDocument, start: number, end: number) {
  return { start: document.positionAt(start), end: document.positionAt(end) };
}

// Preserve UTF-16 offsets while hiding CSS comments, strings and escapes. An
// incomplete comment or string must not look like whitespace at the cursor.
function maskCss(css: string): string {
  return css.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S]?)*"?|'(?:[^'\\]|\\[\s\S]?)*'?|\\[\s\S]?/g,
    (token) => {
      const comment =
        token.startsWith("/*") && token.length >= 4 && token.endsWith("*/");
      return (comment ? " " : "\0").repeat(token.length);
    },
  );
}

function hasPandaDirective(css: string): boolean {
  return (
    css.includes("@panda") &&
    /(?:^|[{};])\s*@panda(?=$|[\s();{}\[\]#/\0])/.test(maskCss(css))
  );
}

const groupEnds = new Map([
  ["{", "}"],
  ["(", ")"],
  ["[", "]"],
]);
const kindPrelude = /^\s*@panda\s+([\w-]*)$/;

function topLevelPrelude(prefix: string): string | undefined {
  const css = maskCss(prefix);
  const groups: string[] = [];
  let start = 0;
  for (const { 0: token, index } of css.matchAll(/[{}()[\];]/g)) {
    const end = groupEnds.get(token);
    if (end) groups.push(end);
    else if (token === groups.at(-1)) groups.pop();
    if (!groups.length && (token === "}" || token === ";")) start = index + 1;
  }
  if (!groups.length) return css.slice(start);
}

function complete(
  document: TextDocument,
  position: Position,
): CompletionItem[] {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const prelude = topLevelPrelude(css.slice(0, offset));
  if (prelude === undefined) return [];

  const kind = kindPrelude.exec(prelude)?.[1];
  const atRule = /^\s*(@[\w-]*)?$/.exec(prelude);
  if (kind === undefined && !atRule) return [];

  const prefix = kind ?? atRule?.[1] ?? "";
  const tail =
    kind !== undefined || prefix ? /^[\w-]*/.exec(css.slice(offset))![0] : "";
  const range = rangeAt(document, offset - prefix.length, offset + tail.length);
  return (kind === undefined ? [directive] : keywords)
    .filter(({ label }) => label.startsWith(prefix))
    .map((item) => ({
      ...item,
      kind: CompletionItemKind.Keyword,
      textEdit: { range, newText: item.label },
    }));
}

function hover(
  document: TextDocument,
  position: Position,
  format: MarkupKind,
): Hover | null {
  const css = document.getText();
  const offset = document.offsetAt(position);
  const end = offset + /^@?[\w-]*/.exec(css.slice(offset))![0].length;
  const prelude = topLevelPrelude(css.slice(0, end));
  if (prelude === undefined) return null;

  const kind = kindPrelude.exec(prelude)?.[1];
  const item = /^\s*@panda$/.test(prelude)
    ? directive
    : keywords.find(({ label }) => label === kind);
  if (!item) return null;

  const signature =
    format === MarkupKind.Markdown
      ? "```css\n" + item.detail + "\n```"
      : item.detail;
  return {
    range: rangeAt(document, end - item.label.length, end),
    contents: { kind: format, value: `${signature}\n\n${item.documentation}` },
  };
}
