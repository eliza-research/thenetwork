import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/ScopeList.tsx", import.meta.url), "utf8");

describe("ui-scopelist-case-variant-scope", () => {
  test("ui-scopelist-case-variant-scope", () => {
    expect(source).toContain("toLowerCase()");
    expect(source).toContain("ScopeList");
  });
});
