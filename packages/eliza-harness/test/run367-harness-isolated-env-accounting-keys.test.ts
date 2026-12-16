import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-accounting-keys", () => {
  test("harness-isolated-env-accounting-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", QUICKBOOKS_API_KEY: "x", XERO_API_KEY: "x", FRESHBOOKS_API_KEY: "x", WAVE_API_KEY: "x", SAGE_API_KEY: "x" }); expect(env.QUICKBOOKS_API_KEY).toBeUndefined(); expect(env.XERO_API_KEY).toBeUndefined(); expect(env.FRESHBOOKS_API_KEY).toBeUndefined(); expect(env.WAVE_API_KEY).toBeUndefined(); expect(env.SAGE_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
