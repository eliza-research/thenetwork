import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Disclosure.tsx", import.meta.url), "utf8");

describe("ui-disclosure-blank-children", () => {
  test("ui-disclosure-blank-children", () => {
    expect(source).toContain("children.trim()");
    expect(source).toContain("Disclosure");
  });
});
