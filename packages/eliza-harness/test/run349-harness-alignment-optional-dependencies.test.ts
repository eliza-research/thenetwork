import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-optional-dependencies", () => {
  test("harness-alignment-optional-dependencies", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("optionalDependencies"); }
    { expect(source).toContain("readDependencies"); }
  });
});
