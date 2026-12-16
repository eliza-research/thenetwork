import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-museum-keys", () => {
  test("harness-isolated-env-museum-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", VEEVART_API_KEY: "x", ACME_TICKETING_API_KEY: "x", BLACKBAUD_ALTRU_API_KEY: "x", GATEWAY_TICKETING_API_KEY: "x", TESSITURA_API_KEY: "x" }); expect(env.VEEVART_API_KEY).toBeUndefined(); expect(env.ACME_TICKETING_API_KEY).toBeUndefined(); expect(env.BLACKBAUD_ALTRU_API_KEY).toBeUndefined(); expect(env.GATEWAY_TICKETING_API_KEY).toBeUndefined(); expect(env.TESSITURA_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
