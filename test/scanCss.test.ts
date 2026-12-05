import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCssImport } from "../src/cssImports";
import { scanCss } from "../src/scanCss";

const scan = (css: string) => scanCss({ css, base: "/proj/src" });

function inTemp(run: (base: string) => void) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pandatail-imports-")));
  try {
    run(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

describe("scanCss imports", () => {
  test("a package reference collects metadata but not root variables until imported", () =>
    inTemp((base) => {
      const pkg = join(base, "node_modules/design");
      const entry = join(pkg, "style.css");
      const theme = join(pkg, "theme.pcss");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), '{"style":"./style"}');
      writeFileSync(
        entry,
        '@import "./theme.pcss"; @custom-variant shared (&:hover);',
      );
      writeFileSync(theme, ":root { --local-value: blue; }");
      expect(resolveCssImport("design", base)).toBe(entry);

      const reference = '@reference "design";';
      const vars = new Map<string, string>();
      const scanned = scanCss({ css: reference, base }, vars);
      expect(scanned.conditions).toEqual({ shared: "&:hover" });
      expect(vars.size).toBe(0);
      expect(scanned.files).toEqual([entry, theme]);
      expect(
        scanCss({ css: reference, base, followImports: false }).files,
      ).toEqual([]);

      const css = `${reference} @import url("./node_modules/design/style.css");`;
      expect(scanCss({ css, base }, vars).files).toEqual([entry, theme]);
      expect(vars.get("--local-value")).toBe("blue");
    }));

  test("does not follow URL imports, JS exports or unexported files", () =>
    inTemp((base) => {
      const pkg = join(base, "node_modules/design");
      const cssFile = join(pkg, "private.css");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        '{"exports": {".": "./private.css", "./js.css": "./index.js"}}',
      );
      writeFileSync(cssFile, "@custom-variant shared (&:hover);");
      writeFileSync(
        join(pkg, "index.js"),
        'throw new Error("Not a stylesheet");',
      );
      const ids = [
        "design/js.css",
        "design/private.css",
        "./node_modules/design/index.js",
        "https://example.com/style.css",
        "//example.com/style.css",
        "data:text/css,body{}",
        pathToFileURL(cssFile).href,
      ];
      for (const id of ids) expect(resolveCssImport(id, base)).toBeUndefined();
      const css = `${ids.map((id) => `@import "${id}";`).join("\n")} @import url("design");`;
      expect(scanCss({ css, base }).files).toEqual([]);
    }));
});

describe("scanCss @source", () => {
  test("resolves @source and @source not against the stylesheet dir", () => {
    const r = scan(`@source "../ui"; @source not "../ui/skip.tsx";`);
    expect(r.sources).toEqual(["/proj/ui"]);
    expect(r.excludes).toEqual(["/proj/ui/skip.tsx"]);
  });

  test("inline() sources are reported, not silently dropped", () => {
    const r = scan(`@source inline("underline");`);
    expect(r.sources).toEqual([]);
    expect(r.warnings.length).toBe(1);
  });
});

describe("scanCss @custom-variant", () => {
  test("parenthesised selector form", () => {
    expect(scan(`@custom-variant dark (&:where(.dark, .dark *));`).conditions).toEqual({
      dark: "&:where(.dark, .dark *)",
    });
  });

  test("block form with a single selector around @slot", () => {
    expect(scan(`@custom-variant hocus { &:hover, &:focus { @slot; } }`).conditions).toEqual({
      hocus: "&:hover, &:focus",
    });
  });

  test("block form with a single at-rule around @slot", () => {
    expect(
      scan(`@custom-variant coarse { @media (pointer: coarse) { @slot; } }`).conditions,
    ).toEqual({ coarse: "@media (pointer: coarse)" });
  });

  test("anything fancier warns instead of guessing", () => {
    const r = scan(`@custom-variant fancy { &:hover { color: red; @slot; } }`);
    expect(r.conditions).toEqual({});
    expect(r.warnings[0]).toContain("fancy");
  });
});
