import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-podcast-keys", () => {
  test("harness-isolated-env-podcast-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("TRANSISTOR_API_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
