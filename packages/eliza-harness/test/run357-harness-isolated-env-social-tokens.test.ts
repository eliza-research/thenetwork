import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-social-tokens", () => {
  test("harness-isolated-env-social-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("TWITTER_API_SECRET"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
