import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-git-version", () => {
  test("harness-alignment-git-version", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("git protocol"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
