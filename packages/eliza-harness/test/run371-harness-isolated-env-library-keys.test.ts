import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-library-keys", () => {
  test("harness-isolated-env-library-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SIRSIDYNIX_API_KEY: "x", BIBLIOCOMMONS_API_KEY: "x", OVERDRIVE_API_KEY: "x", HOOPLA_API_KEY: "x", INNOVATIVE_ILS_API_KEY: "x" }); expect(env.SIRSIDYNIX_API_KEY).toBeUndefined(); expect(env.BIBLIOCOMMONS_API_KEY).toBeUndefined(); expect(env.OVERDRIVE_API_KEY).toBeUndefined(); expect(env.HOOPLA_API_KEY).toBeUndefined(); expect(env.INNOVATIVE_ILS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
