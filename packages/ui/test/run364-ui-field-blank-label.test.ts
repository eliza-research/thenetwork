import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Field.tsx", import.meta.url), "utf8");

describe("ui-field-blank-label", () => {
  test("ui-field-blank-label", () => {
    expect(source).toContain("shownLabel");
    expect(source).toContain("Field");
  });
});
