import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-push-keys", () => {
  test("harness-isolated-env-push-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("FCM_SERVER_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
