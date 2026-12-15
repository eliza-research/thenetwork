import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-checkout-root-building-suffix", () => {
  test("harness-checkout-root-building-suffix", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain(".building"); }
    { expect(source).toContain("checkout"); }
  });
});
