import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-fitness-studio-keys", () => {
  test("harness-isolated-env-fitness-studio-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", MINDBODY_API_KEY: "x", CLASSPASS_API_KEY: "x", GLOFOX_API_KEY: "x", MARIANA_TEK_API_KEY: "x", WODIFY_API_KEY: "x" }); expect(env.MINDBODY_API_KEY).toBeUndefined(); expect(env.CLASSPASS_API_KEY).toBeUndefined(); expect(env.GLOFOX_API_KEY).toBeUndefined(); expect(env.MARIANA_TEK_API_KEY).toBeUndefined(); expect(env.WODIFY_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
