import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-range", () => {
  test("harness-alignment-range", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("version-range");
    expect(source).toContain("assertRuntimeAlignment");
    expect(source).toContain("latest");
  });
});
