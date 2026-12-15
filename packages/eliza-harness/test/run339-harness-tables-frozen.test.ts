import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-tables-frozen", () => {
  test("harness-tables-frozen", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("Object.freeze([\"effect\""); expect(source).toContain("Object.freeze({ name: \"@elizaos/core\"");
    expect(source).toContain("PREPARED_PACKAGES");
  });
});
