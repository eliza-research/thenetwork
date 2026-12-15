import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-padded-command", () => {
  test("harness-runcommand-padded-command", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("spawnSync(command.trim()"); }
    { expect(source).toContain("runCommand"); }
  });
});
