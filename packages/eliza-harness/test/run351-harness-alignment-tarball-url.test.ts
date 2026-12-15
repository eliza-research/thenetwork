import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-tarball-url", () => {
  test("harness-alignment-tarball-url", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("tarball-url"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
