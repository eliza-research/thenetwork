import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-args-nul", () => {
  test("harness-runcommand-args-nul", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("contains a NUL"); }
    { expect(source).toContain("runCommand"); }
  });
});
