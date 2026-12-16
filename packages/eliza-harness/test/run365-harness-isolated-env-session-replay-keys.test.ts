import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-session-replay-keys", () => {
  test("harness-isolated-env-session-replay-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("HEAP_API_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
