import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-timeout", () => {
  test("harness-runcommand-timeout", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("timeout: options.inherit");
    expect(source).toContain("spawnSync");
  });
});
