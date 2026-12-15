import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alone-lock-parent-file", () => {
  test("harness-alone-lock-parent-file", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("Cannot create the checkout parent"); }
    { expect(source).toContain("alone"); }
  });
});
