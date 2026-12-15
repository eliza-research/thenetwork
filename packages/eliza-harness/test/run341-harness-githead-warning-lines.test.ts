import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-githead-warning-lines", () => {
  test("harness-githead-warning-lines", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("/^[0-9a-f]{40}$/.test(line)");
    expect(source).toContain("gitHead");
  });
});
