import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-buildbase-alignment-before-stamp", () => {
  test("harness-buildbase-alignment-before-stamp", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("assertRuntimeAlignment(at);\n  const stampDir"); }
    { expect(source).toContain("stampDir"); }
  });
});
