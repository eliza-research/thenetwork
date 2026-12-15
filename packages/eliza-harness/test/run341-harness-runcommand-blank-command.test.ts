import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-blank-command", () => {
  test("harness-runcommand-blank-command", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("runCommand needs a command");
    expect(source).toContain("runCommand");
  });
});
