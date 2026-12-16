import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-sales-keys", () => {
  test("harness-isolated-env-sales-keys", () => {
    const env = isolatedEnv({ OUTREACH_API_KEY: "x", SALESLOFT_API_KEY: "x", APOLLO_API_KEY: "x", ZOOMINFO_API_KEY: "x", CLEARBIT_API_KEY: "x", KEEP_ME: "yes" }); expect(env["OUTREACH_API_KEY"]).toBeUndefined(); expect(env["SALESLOFT_API_KEY"]).toBeUndefined(); expect(env["APOLLO_API_KEY"]).toBeUndefined(); expect(env["ZOOMINFO_API_KEY"]).toBeUndefined(); expect(env["CLEARBIT_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
