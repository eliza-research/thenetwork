import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-npm-alias", () => {
  test("harness-alignment-npm-alias", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("npm-alias"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
