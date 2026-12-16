import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Button.tsx", import.meta.url), "utf8");

describe("ui-button-danger-large-variant", () => {
  test("ui-button-danger-large-variant", () => {
    expect(source).toContain("normalizedVariant");
    expect(source).toContain("Button");
  });
});
