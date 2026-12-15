import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-cwd-file", () => {
  test("harness-runcommand-cwd-file", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("Command cwd is not a directory"); }
    { expect(source).toContain("runCommand"); }
  });
});
