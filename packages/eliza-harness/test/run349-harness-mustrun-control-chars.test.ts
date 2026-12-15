import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-mustrun-control-chars", () => {
  test("harness-mustrun-control-chars", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("u0000-"); }
    { expect(source).toContain("mustRun"); }
  });
});
