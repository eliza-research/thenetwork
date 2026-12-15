import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-payment-keys", () => {
  test("harness-isolated-env-more-payment-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("PAYPAL_CLIENT_SECRET"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
