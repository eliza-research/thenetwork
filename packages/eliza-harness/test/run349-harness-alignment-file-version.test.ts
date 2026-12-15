import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-file-version", () => {
  test("harness-alignment-file-version", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("local path protocol"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
