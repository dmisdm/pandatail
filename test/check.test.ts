import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzePandaDocument,
  checkPandaDocument,
  checkProject,
  type CheckResult,
} from "../src/check";

async function inTemp(run: (cwd: string) => void | Promise<void>) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-check-")));
  try {
    await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function runCli(cwd: string, command: string, ...args: string[]) {
  return Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      command,
      "--cwd",
      cwd,
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 5_000 },
  );
}

function checkCli(cwd: string, ...args: string[]) {
  const proc = runCli(cwd, "check", "--json", ...args);
  expect(proc.stderr.toString()).toBe("");
  return {
    exitCode: proc.exitCode,
    result: JSON.parse(proc.stdout.toString()) as CheckResult,
  };
}

test("check accepts CSS and JSON compositions, Tailwind and semantic tokens, and raw CSS values", () => inTemp(async (cwd) => {
  writeFileSync(join(cwd, "app.css"), '@theme { --color-panel: red; } @reference "./design.panda.css";');
  writeFileSync(join(cwd, "panda.json"), JSON.stringify({ theme: { extend: {
    textStyles: { caption: { value: { fontSize: "1rem" } } },
    semanticTokens: { colors: { raised: { value: "{colors.panel}" } } },
  } } }));
  const design = join(cwd, "design.panda.css");
  writeFileSync(design, [
    '@panda config "./panda.json";',
    '@panda layer-style surface.DEFAULT { background-color: token(colors.raised); }',
    '@panda animation-style enter { animation-duration: 200ms; }',
    '@panda recipe card {',
    '  layer-style: surface; text-style: caption; animation-style: enter;',
    '  color: rebeccapurple; box-shadow: var(--app-shadow);',
    '  background-color: token(colors.optional, white);',
    '  &::before { content: "token(colors.not-a-ref)"; }',
    '}',
  ].join("\n"));
  const options = { cwd, css: "app.css" };
  expect(await checkProject(options)).toEqual({ files: [], diagnostics: [] });
  expect(existsSync(join(cwd, "styled-system"))).toBe(false);

  writeFileSync(design, [
    '@panda layer-style surface.raised { background-color: white; }',
    '@panda recipe card {',
    '  layer-style: surface.razed;',
    '  @option density compact { color: token(colors.missing); }',
    '}',
  ].join("\n"));
  const { diagnostics } = await checkProject(options);
  expect(diagnostics).toEqual([
    expect.objectContaining({
      code: "panda-composition-reference", severity: "error", file: design,
      location: { start: { line: 3, column: 16 }, end: { line: 3, column: 29 } },
      message: expect.stringContaining("Available: surface.raised"),
    }),
    expect.objectContaining({
      code: "panda-token-reference", severity: "error", file: design,
      location: { start: { line: 4, column: 42 }, end: { line: 4, column: 56 } },
      message: expect.stringContaining("colors.missing"),
    }),
  ]);
}));

test("checks independent bad rules with input ranges and gives valid recipe choices", () => {
  const file = join(import.meta.dir, "design.panda.css");
  const diagnostics = checkPandaDocument([
    '@option layout open { display: grid; }',
    '@panda sprite title { font-size: 1rem; }',
    '@panda recipe card {',
    '  @option density compact { padding: 1rem; }',
    '  @defaults { density: compter; }',
    '}',
    '@panda recipe button {',
    '  @option size sm { padding: 1rem; }',
    '  @option size sm { padding: 2rem; }',
    '}',
  ].join("\n"), file);
  expect(diagnostics.map((issue) => issue.code)).toEqual(Array(4).fill("panda-syntax"));
  expect(diagnostics[0]?.message).toContain("@option must be inside an @panda recipe");
  expect(diagnostics[1]?.location?.start).toEqual({ line: 2, column: 8 });
  expect(diagnostics[2]).toMatchObject({
    file,
    message: expect.stringContaining("Expected one of: compact"),
    location: { start: { line: 5, column: 24 }, end: { line: 5, column: 31 } },
  });
  expect(diagnostics[3]?.message).toContain("Duplicate recipe option: size sm");
});

test("document analysis maps authored @apply candidates in valid Panda styles", () => {
  const file = join(import.meta.dir, "design.panda.css");
  const css = [
    '@reference "./missing.css";',
    ".outside { @apply ignored; }",
    "@panda recipe card {",
    "  @apply /* leading */ flex/* trailing */",
    '    before:content-["/*literal*/"] bg-/* --not-a-mixin',
    "      */panel;",
    "  @option density compact { &:hover { @apply p-[10px]; } }",
    "  @defaults { density: compact; }",
    "}",
    "@panda layer-style broken { @apply also-ignored; @unsupported; }",
  ].join("\n");
  const { diagnostics, panda } = analyzePandaDocument(css, file);
  expect(diagnostics).toEqual([
    expect.objectContaining({
      code: "panda-syntax",
      file,
      message: expect.stringContaining("@unsupported"),
    }),
  ]);
  expect(checkPandaDocument(css, file)).toEqual(diagnostics);
  expect(panda?.applies).toEqual([
    {
      name: "flex",
      file,
      location: {
        start: { line: 4, column: 24 },
        end: { line: 4, column: 28 },
      },
    },
    {
      name: 'before:content-["/*literal*/"]',
      file,
      location: { start: { line: 5, column: 5 }, end: { line: 5, column: 35 } },
    },
    {
      name: "bg-panel",
      file,
      location: {
        start: { line: 5, column: 36 },
        end: { line: 6, column: 14 },
      },
    },
    {
      name: "p-[10px]",
      file,
      location: {
        start: { line: 7, column: 46 },
        end: { line: 7, column: 54 },
      },
    },
  ]);
});

test("check --json pinpoints an unknown @apply candidate in referenced CSS", () =>
  inTemp((cwd) => {
    writeFileSync(
      join(cwd, "app.css"),
      '@theme { --color-panel: red; } @reference "./design.panda.css";',
    );
    const design = join(cwd, "design.panda.css");
    const writeDesign = (candidate: string) =>
      writeFileSync(
        design,
        [
          "@panda layer-style panel {",
          "  @apply flex /* missing-utility */",
          `    /*lead*/${candidate}/*tail*/ bg-panel;`,
          "}",
        ].join("\n"),
      );
    writeDesign("missing-utility");
    expect(checkCli(cwd, "--css", "app.css")).toMatchObject({
      exitCode: 1,
      result: {
        diagnostics: [
          {
            code: "panda-apply",
            severity: "error",
            file: design,
            message: expect.stringContaining(
              "Cannot apply unknown utility class `missing-utility`",
            ),
            location: {
              start: { line: 3, column: 13 },
              end: { line: 3, column: 28 },
            },
          },
        ],
      },
    });

    writeDesign("underline");
    expect(checkCli(cwd, "--css", "app.css")).toEqual({
      exitCode: 0,
      result: { files: [], diagnostics: [] },
    });
    expect(existsSync(join(cwd, "styled-system"))).toBe(false);
  }));

test.each(["build", "codegen", "cssgen", "watch"])(
  "%s refuses unknown token() references before writing output",
  (command) =>
    inTemp((cwd) => {
      const design = join(cwd, "design.panda.css");
      writeFileSync(join(cwd, "app.css"), '@reference "./design.panda.css";');
      writeFileSync(
        design,
        "@panda layer-style panel {\n  color: token(colors.absent);\n}",
      );

      const proc = runCli(cwd, command, "--css", "app.css", "--out", "out.css");
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain(
        `${design}:2:16: error [panda-token-reference] Unknown Panda token: colors.absent`,
      );
      expect(existsSync(join(cwd, "styled-system"))).toBe(false);
      expect(existsSync(join(cwd, "out.css"))).toBe(false);
    }),
);

test("check --shadcn reports CSS syntax errors at the referenced file and writes no output", () => inTemp((cwd) => {
  writeFileSync(join(cwd, "components.json"), JSON.stringify({ tailwind: { css: "app.css" } }));
  writeFileSync(join(cwd, "app.css"), '@reference "./design.panda.css";');
  const design = join(cwd, "design.panda.css");
  writeFileSync(design, "\n@panda text-style title {\n");
  const { exitCode, result } = checkCli(cwd, "--shadcn");
  expect(exitCode).toBe(1);
  expect(result.diagnostics).toEqual([expect.objectContaining({
    file: design, code: "css-syntax", severity: "error", message: "Unclosed block",
    location: expect.objectContaining({ start: { line: 2, column: 1 } }),
  })]);
  expect(existsSync(join(cwd, "styled-system"))).toBe(false);
}));

test("check supports JSON output for setup errors", () => inTemp((cwd) => {
  writeFileSync(join(cwd, "components.json"), "{");
  expect(checkCli(cwd, "--shadcn")).toMatchObject({
    exitCode: 1,
    result: { diagnostics: [{ file: join(cwd, "components.json"), severity: "error" }] },
  });
  writeFileSync(join(cwd, "app.css"), '@panda config "./panda.json";');
  writeFileSync(join(cwd, "panda.json"), '{"include":[false]}');
  expect(checkCli(cwd, "--css", "app.css")).toMatchObject({
    exitCode: 1,
    result: { diagnostics: [{
      code: "panda-config", file: join(cwd, "panda.json"), message: expect.stringContaining('"include" must be an array of strings'),
    }] },
  });
}));

test("check includes Panda source diagnostics and only fails on warnings if requested", () => inTemp((cwd) => {
  writeFileSync(join(cwd, "app.css"), '@source inline("underline");');
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "app.ts"), 'import { css } from "../styled-system/css"; css({ color: "token(colors.missing)" });');
  const normal = checkCli(cwd, "--css", "app.css");
  expect(normal.exitCode).toBe(0);
  expect(normal.result.files).toEqual([join(cwd, "src", "app.ts")]);
  expect(normal.result.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "tailwind-source", severity: "warning", file: join(cwd, "app.css") }),
    expect.objectContaining({ code: "unknown_token_reference", severity: "warning", file: join(cwd, "src", "app.ts") }),
  ]));
  expect(checkCli(cwd, "--css", "app.css", "--warnings-as-errors").exitCode).toBe(1);
  expect(existsSync(join(cwd, "styled-system"))).toBe(false);

  const built = runCli(cwd, "build", "--css", "app.css");
  expect(built.exitCode).toBe(0);
  const stderr = built.stderr.toString();
  expect(stderr.match(/\[tailwind-source\]/g)).toHaveLength(1);
  expect(stderr.match(/\[unknown_token_reference\]/g)).toHaveLength(1);
  expect(existsSync(join(cwd, "styled-system", "styles.css"))).toBe(true);
}));

test("check warns on misspelled style properties, not CSS values or configured Panda utilities", () =>
  inTemp(async (cwd) => {
    const file = join(cwd, "app.css");
    writeFileSync(
      file,
      `
.outside { unrelated: no-check; }
@panda recipe card {
  bg: panel;
  --card-gap: 2rem;
  -webkit-line-clamp: 2;
  surface-tone: quiet;
  tone: quiet;
  @option density compact {
    @media (width > 30rem) { font-szie: 1rem; }
  }
  @defaults { density: compact; }
}`,
    );
    const result = await checkProject({
      cwd,
      css: "app.css",
      config: {
        utilities: {
          extend: {
            surfaceTone: {
              className: "tone",
              shorthand: "tone",
              values: ["quiet"],
            },
          },
        },
      },
    });
    expect(result.diagnostics).toEqual([
      {
        code: "panda-unknown-property",
        severity: "warning",
        file,
        message: "Unknown CSS or Panda property: font-szie",
        location: {
          start: { line: 10, column: 30 },
          end: { line: 10, column: 39 },
        },
      },
    ]);
  }));

test("check lets Tailwind resolve extensionless CSS imports", () => inTemp(async (cwd) => {
  writeFileSync(join(cwd, "theme.css"), "@theme { --color-panel: red; }");
  writeFileSync(join(cwd, "app.css"), '@import "./theme"; @panda layer-style surface { color: token(colors.panel); }');
  expect((await checkProject({ cwd, css: "app.css" })).diagnostics).toEqual([]);
}));
