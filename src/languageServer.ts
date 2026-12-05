import type { Diagnostic as PandaDiagnostic, SourceLocation } from "@pandacss/compiler-shared";
import { fileURLToPath } from "node:url";
import {
  createConnection,
  DiagnosticSeverity,
  MarkupKind,
  PositionEncodingKind,
  TextDocuments,
  TextDocumentSyncKind,
  type Diagnostic,
} from "vscode-languageserver/node.js";
import { TextDocument } from "vscode-languageserver-textdocument";
import { analyzePandaDocument } from "./check";
import {
  loadStyleEnvironment,
  styleDefinition,
  type OpenStylesheet,
  type StyleEnvironment,
} from "./editorSymbols";
import type { PandaCss } from "./pandaCss";
import {
  complete,
  completeStyleSymbols,
  hasPandaDirective,
  hover,
  importDefinition,
  rangeAt,
  styleCompletionAt,
  styleReferenceAt,
} from "./pandaEditor";

const severity = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  info: DiagnosticSeverity.Information,
};

export function runLanguageServer(): void {
  const connection = createConnection(process.stdin, process.stdout);
  const documents = new TextDocuments(TextDocument);
  const withDiagnostics = new Set<string>();
  const liveChecks = new Map<
    string,
    {
      document: TextDocument;
      version: number;
      origin: OpenStylesheet;
      panda: PandaCss;
      local: PandaDiagnostic[];
    }
  >();
  const environments = new Map<
    string,
    {
      until: number;
      result: Promise<StyleEnvironment | undefined>;
    }
  >();
  let revision = 0;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverFormat: MarkupKind = MarkupKind.PlainText;
  let completionFormat: MarkupKind = MarkupKind.PlainText;

  const openStylesheets = () =>
    documents.all().flatMap((document) => {
      const sheet = openStylesheet(document);
      return sheet ? [sheet] : [];
    });
  const environmentFor = (origin: OpenStylesheet) => {
    const now = Date.now();
    const cached = environments.get(origin.uri);
    if (cached && now < cached.until) return cached.result;
    const result = loadStyleEnvironment(origin, openStylesheets()).catch(() => undefined);
    // Reuse recent work between completion and lint but don't keep a stale disk snapshot.
    environments.set(origin.uri, { until: now + 1000, result });
    return result;
  };
  const publish = (document: TextDocument, version: number, issues: PandaDiagnostic[]) => {
    const diagnostics = issues.map((issue) => toDiagnostic(document, issue));
    if (diagnostics.length) withDiagnostics.add(document.uri);
    else withDiagnostics.delete(document.uri);
    void connection.sendDiagnostics({
      uri: document.uri,
      version,
      diagnostics,
    });
  };
  const refresh = () => {
    environments.clear();
    const expected = ++revision;
    clearTimeout(checkTimer);
    if (!liveChecks.size) return;
    checkTimer = setTimeout(() => {
      for (const { document, version, origin, panda, local } of liveChecks.values()) {
        void environmentFor(origin).then((environment) => {
          if (expected !== revision || version !== document.version) return;
          publish(document, version, [...local, ...lintStyleReferences(panda, environment)]);
        });
      }
    }, 120);
  };

  connection.onInitialize(({ capabilities }) => {
    hoverFormat = capabilities.textDocument?.hover?.contentFormat?.[0] ?? MarkupKind.PlainText;
    completionFormat =
      capabilities.textDocument?.completion?.completionItem?.documentationFormat?.[0] ??
      MarkupKind.PlainText;
    return {
      serverInfo: { name: "Pandatail" },
      capabilities: {
        positionEncoding: PositionEncodingKind.UTF16,
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
        },
        completionProvider: {
          triggerCharacters: ["@", " ", ":", "-", "(", ".", "/"],
        },
        hoverProvider: true,
        definitionProvider: true,
      },
    };
  });

  documents.onDidChangeContent(({ document }) => {
    const { uri, version } = document;
    const file = cssFile(document);
    const css = document.getText();
    const eligible = file !== undefined && (/\.panda\.css$/i.test(file) || hasPandaDirective(css));
    liveChecks.delete(uri);
    if (eligible) {
      const { diagnostics, panda } = analyzePandaDocument(css, file);
      const origin = openStylesheet(document);
      if (origin && panda && (panda.applies?.length || panda.references.length)) {
        liveChecks.set(uri, {
          document,
          version,
          origin,
          panda,
          local: diagnostics,
        });
      }
      publish(document, version, diagnostics);
    } else if (withDiagnostics.has(uri)) {
      publish(document, version, []);
    }
    // Any open CSS buffer can supply a theme, not only files containing @panda.
    if (file !== undefined) refresh();
  });

  documents.onDidClose(({ document }) => {
    liveChecks.delete(document.uri);
    if (withDiagnostics.delete(document.uri)) {
      void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
    }
    if (cssFile(document) !== undefined) refresh();
  });
  connection.onDidChangeWatchedFiles(refresh);

  connection.onCompletion(async ({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    if (!document || cssFile(document) === undefined) return [];
    const origin = openStylesheet(document);
    const request = origin && styleCompletionAt(document, position);
    const fallback = complete(document, position, completionFormat);
    if (!request) return fallback;
    const version = document.version;
    const environment = await environmentFor(origin);
    if (version !== document.version || !documents.get(document.uri)) return [];
    return completeStyleSymbols(request, environment, fallback);
  });

  connection.onHover(({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    return document && cssFile(document) !== undefined
      ? hover(document, position, hoverFormat)
      : null;
  });

  connection.onDefinition(({ textDocument, position }) => {
    const document = documents.get(textDocument.uri);
    const origin = document && openStylesheet(document);
    if (!document || !origin) return null;
    const imported = importDefinition(document, position, origin.file);
    if (imported) return imported;
    const reference = styleReferenceAt(document, position);
    if (!reference) return null;
    return styleDefinition(reference, origin, openStylesheets());
  });

  documents.listen(connection);
  connection.listen();
}

function lintStyleReferences(panda: PandaCss, environment?: StyleEnvironment): PandaDiagnostic[] {
  const ds = environment?.designSystem;
  if (!environment?.complete || !ds) return [];
  const diagnostics: PandaDiagnostic[] = [];
  const candidates = panda.applies ?? [];
  const names = [...new Set(candidates.map(({ name }) => name))];
  let missing = new Set<string>();
  try {
    const expanded = ds.candidatesToCss(names);
    missing = new Set(names.filter((_, index) => expanded[index] === null));
  } catch {
    // A partially edited Tailwind definition may fail to expand.
  }
  for (const { name, ...site } of candidates) {
    if (missing.has(name))
      diagnostics.push({
        ...site,
        code: "panda-apply",
        severity: "error",
        message: `Unknown Tailwind utility in @apply: ${name}`,
      });
  }
  if (!environment.pandaConfig) {
    const tokens = new Set(environment.tokens);
    const compositions = new Set(environment.compositions);
    for (const { category, name, ...site } of panda.references) {
      if (category === "tokens" ? tokens.has(name) : compositions.has(`${category}.${name}`))
        continue;
      diagnostics.push({
        ...site,
        code: category === "tokens" ? "panda-token-reference" : "panda-composition-reference",
        severity: "warning",
        message: `Unknown ${category === "tokens" ? "Panda token" : category.slice(0, -1)} in the CSS theme: ${name}`,
      });
    }
  }
  return diagnostics;
}

function openStylesheet(document: TextDocument): OpenStylesheet | undefined {
  if (!document.uri.startsWith("file:")) return;
  const file = cssFile(document);
  if (file) return { file, uri: document.uri, css: document.getText() };
}

function cssFile(document: TextDocument): string | undefined {
  let file = document.uri;
  try {
    const uri = new URL(file);
    file = uri.protocol === "file:" ? fileURLToPath(uri) : decodeURIComponent(uri.pathname);
  } catch {
    // Non-file editor buffers can still be identified by their language ID.
  }
  if (document.languageId === "css" || /\.css$/i.test(file)) return file;
}

function toDiagnostic(document: TextDocument, diagnostic: PandaDiagnostic): Diagnostic {
  const offsetAt = ({ line, column }: SourceLocation) =>
    document.offsetAt({ line: line - 1, character: column - 1 });
  const { location } = diagnostic;
  const start = location ? offsetAt(location.start) : 0;
  let end = location ? offsetAt(location.end) : start;
  if (end <= start) {
    const text = document.getText();
    const wide = (text.codePointAt(start) ?? 0) > 0xffff || text.startsWith("\r\n", start);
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
