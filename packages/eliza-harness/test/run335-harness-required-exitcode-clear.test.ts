import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-required-exitcode-clear", () => {
  test("harness-required-exitcode-clear", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("process.exitCode = undefined");
    expect(source).toContain("required");
  });
});
