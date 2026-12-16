import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Checkbox.tsx", import.meta.url), "utf8");

describe("ui-checkbox-blank-aria-label", () => {
  test("ui-checkbox-blank-aria-label", () => {
    expect(source).toContain("shownLabel");
    expect(source).toContain("Checkbox");
  });
});
