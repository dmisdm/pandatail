import { describe, expect, test } from "bun:test";
import { scanCss } from "../src/scanCss";

const scan = (css: string) => scanCss({ css, base: "/proj/src" });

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
