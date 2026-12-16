import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/FilterBar.tsx", import.meta.url), "utf8");

describe("ui-filterbarfocus-blank-label", () => {
  test("ui-filterbarfocus-blank-label", () => {
    { expect(source).toContain("label.trim()"); }
    { expect(source).toContain("FilterBarFocus"); }
  });
});
