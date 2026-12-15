import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-githead-blank-root", () => {
  test("harness-githead-blank-root", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("!root.trim()) return undefined"); }
    { expect(source).toContain("gitHead"); }
  });
});
