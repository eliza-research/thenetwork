import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-cwd-file", () => {
  test("harness-runcommand-cwd-file", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    const run = source.slice(source.indexOf("function runCommand"), source.indexOf("function mustRun"));
    expect(run).toContain("Command cwd is not a directory");
    expect(run).toContain("Command cwd does not exist");
  });
});
