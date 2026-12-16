import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-photography-keys", () => {
  test("harness-isolated-env-photography-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SHOOTPROOF_API_KEY: "x", PIXIESET_API_KEY: "x", PIC_TIME_API_KEY: "x", SPROUT_STUDIO_API_KEY: "x", HONEYBOOK_API_KEY: "x" }); expect(env.SHOOTPROOF_API_KEY).toBeUndefined(); expect(env.PIXIESET_API_KEY).toBeUndefined(); expect(env.PIC_TIME_API_KEY).toBeUndefined(); expect(env.SPROUT_STUDIO_API_KEY).toBeUndefined(); expect(env.HONEYBOOK_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
