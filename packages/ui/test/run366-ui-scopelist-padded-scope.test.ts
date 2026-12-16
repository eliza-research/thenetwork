import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/ScopeList.tsx", import.meta.url), "utf8");

describe("ui-scopelist-padded-scope", () => {
  test("ui-scopelist-padded-scope", () => {
    expect(source).toContain("scope.trim()");
    expect(source).toContain("ScopeList");
  });
});
