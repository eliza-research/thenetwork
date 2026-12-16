import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-wedding-keys", () => {
  test("harness-isolated-env-wedding-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ZOLA_API_KEY: "x", JOY_WEDDING_API_KEY: "x", MINTED_API_KEY: "x", THE_KNOT_API_KEY: "x", APPY_COUPLE_API_KEY: "x" }); expect(env.ZOLA_API_KEY).toBeUndefined(); expect(env.JOY_WEDDING_API_KEY).toBeUndefined(); expect(env.MINTED_API_KEY).toBeUndefined(); expect(env.THE_KNOT_API_KEY).toBeUndefined(); expect(env.APPY_COUPLE_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
