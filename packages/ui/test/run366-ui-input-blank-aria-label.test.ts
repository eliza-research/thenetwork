import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Input.tsx", import.meta.url), "utf8");

describe("ui-input-blank-aria-label", () => {
  test("ui-input-blank-aria-label", () => {
    expect(source).toContain("shownLabel");
    expect(source).toContain("Input");
  });
});
