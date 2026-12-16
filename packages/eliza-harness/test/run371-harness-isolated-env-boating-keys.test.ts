import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-boating-keys", () => {
  test("harness-isolated-env-boating-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", DOCKWA_API_KEY: "x", BOATSETTER_API_KEY: "x", GETMYBOAT_API_KEY: "x", BOATBOUND_API_KEY: "x", CLICKANDBOAT_API_KEY: "x" }); expect(env.DOCKWA_API_KEY).toBeUndefined(); expect(env.BOATSETTER_API_KEY).toBeUndefined(); expect(env.GETMYBOAT_API_KEY).toBeUndefined(); expect(env.BOATBOUND_API_KEY).toBeUndefined(); expect(env.CLICKANDBOAT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
