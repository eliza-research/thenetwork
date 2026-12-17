import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-consul-token-suffix", () => {
  test("harness-isolated-env-consul-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", HARBORLIGHT_CONSUL_TOKEN: "x", SIGNALTOWER_CONSUL_TOKEN: "x", LANTERNROOM_CONSUL_TOKEN: "x", BEACONPOST_CONSUL_TOKEN: "x", WATCHHOUSE_CONSUL_TOKEN: "x" }); expect(env.HARBORLIGHT_CONSUL_TOKEN).toBeUndefined(); expect(env.SIGNALTOWER_CONSUL_TOKEN).toBeUndefined(); expect(env.LANTERNROOM_CONSUL_TOKEN).toBeUndefined(); expect(env.BEACONPOST_CONSUL_TOKEN).toBeUndefined(); expect(env.WATCHHOUSE_CONSUL_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CONSUL_TOKEN: "x" }).NEW_VENDOR_CONSUL_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CONSUL_TOKENARY: "x" }).NEW_VENDOR_CONSUL_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CONSUL_TOKEN: "x" }).CONSUL_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_consul_token: "x" }).vendor_consul_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCONSUL_TOKEN: "x" }).MYCONSUL_TOKEN).toBe("x");
  });
});
