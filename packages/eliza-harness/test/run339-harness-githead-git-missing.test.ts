import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-githead-git-missing", () => {
  test("harness-githead-git-missing", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("function gitHead"); expect(source).toMatch(/gitHead[\s\S]*?catch \{\s*return undefined;/);
    expect(source).toContain("rev-parse");
  });
});
