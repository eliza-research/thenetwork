import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-node-path", () => {
  test("harness-isolated-env-node-path", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("\"NODE_PATH\""); expect(source).toContain("\"BUN_OPTIONS\"");
    expect(source).toContain("isolatedEnv");
  });
});
