import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-signal-named", () => {
  test("harness-runcommand-signal-named", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("killed by"); }
    { expect(source).toContain("runCommand"); }
  });
});
