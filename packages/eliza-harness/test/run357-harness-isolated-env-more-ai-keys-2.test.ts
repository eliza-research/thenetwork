import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-ai-keys-2", () => {
  test("harness-isolated-env-more-ai-keys-2", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("OPENROUTER_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
