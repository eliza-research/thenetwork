import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Tooltip.tsx", import.meta.url), "utf8");

describe("ui-tooltip-side-case", () => {
  test("ui-tooltip-side-case", () => {
    expect(source).toContain("shownSide");
    expect(source).toContain("Tooltip");
  });
});
