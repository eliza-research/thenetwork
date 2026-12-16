import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-salon-keys", () => {
  test("harness-isolated-env-salon-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FRESHA_API_KEY: "x", VAGARO_API_KEY: "x", BOOKSY_API_KEY: "x", GLOSSGENIUS_API_KEY: "x", BOULEVARD_API_KEY: "x" }); expect(env.FRESHA_API_KEY).toBeUndefined(); expect(env.VAGARO_API_KEY).toBeUndefined(); expect(env.BOOKSY_API_KEY).toBeUndefined(); expect(env.GLOSSGENIUS_API_KEY).toBeUndefined(); expect(env.BOULEVARD_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
