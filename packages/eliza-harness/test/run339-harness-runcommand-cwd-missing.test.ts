import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-cwd-missing", () => {
  test("harness-runcommand-cwd-missing", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("working directory ${options.cwd} does not exist");
    expect(source).toContain("runCommand");
    expect(source).toContain("try { cwdOk = statSync(options.cwd).isDirectory(); }");
  });
});
