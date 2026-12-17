import { describe, expect, test } from "vitest";
import { isIgnoredOverflowFinding } from "./qa-helpers.ts";

describe("QA overflow ignore patterns", () => {
  test("a global or sticky ignore pattern ignores the same selector every time", () => {
    const finding = { kind: "element-overflow", selector: ".banner", overflowPx: 4 } as const;
    for (const pattern of [/\.banner/g, /\.banner/y, /banner/]) {
      expect([0, 1, 2, 3].map(() => isIgnoredOverflowFinding(finding, [pattern]))).toEqual([
        true,
        true,
        true,
        true,
      ]);
    }
  });

  test("document overflow is never ignored and non-matches stay reported", () => {
    expect(
      isIgnoredOverflowFinding({ kind: "document-overflow", selector: ".banner", overflowPx: 4 }, [/banner/g]),
    ).toBe(false);
    expect(
      isIgnoredOverflowFinding({ kind: "element-overflow", selector: ".card", overflowPx: 4 }, [/banner/g]),
    ).toBe(false);
  });
});
