import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-golf-keys", () => {
  test("harness-isolated-env-golf-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FOREUP_API_KEY: "x", CLUB_CADDIE_API_KEY: "x", GOLF_GENIUS_API_KEY: "x", TEEOFF_API_KEY: "x", LIGHTSPEED_GOLF_API_KEY: "x" }); expect(env.FOREUP_API_KEY).toBeUndefined(); expect(env.CLUB_CADDIE_API_KEY).toBeUndefined(); expect(env.GOLF_GENIUS_API_KEY).toBeUndefined(); expect(env.TEEOFF_API_KEY).toBeUndefined(); expect(env.LIGHTSPEED_GOLF_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
