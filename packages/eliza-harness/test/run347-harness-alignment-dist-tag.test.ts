import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-dist-tag", () => {
  test("harness-alignment-dist-tag", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("dist-tag or wildcard");
    expect(source).toContain("exactPin");
    expect(source).toContain("assertRuntimeAlignment");
  });
});
