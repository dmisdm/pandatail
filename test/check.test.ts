import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPandaDocument, checkProject, type CheckResult } from "../src/check";

async function inTemp(run: (cwd: string) => void | Promise<void>) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-check-")));
  try {
    await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function checkCli(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../src/cli.ts"), "check", "--cwd", cwd, "--json", ...args],
    { stdout: "pipe", stderr: "pipe", timeout: 5_000 },
  );
  expect(proc.stderr.toString()).toBe("");
  return { exitCode: proc.exitCode, result: JSON.parse(proc.stdout.toString()) as CheckResult };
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
}));

test("check lets Tailwind resolve extensionless CSS imports", () => inTemp(async (cwd) => {
  writeFileSync(join(cwd, "theme.css"), "@theme { --color-panel: red; }");
  writeFileSync(join(cwd, "app.css"), '@import "./theme"; @panda layer-style surface { color: token(colors.panel); }');
  expect((await checkProject({ cwd, css: "app.css" })).diagnostics).toEqual([]);
}));
