import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-catalog-version", () => {
  test("harness-alignment-catalog-version", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("catalog:"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
