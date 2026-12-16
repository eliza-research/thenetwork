import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-client-secret-suffix", () => {
  test("harness-isolated-env-client-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", VELVETCURTAIN_CLIENT_SECRET: "x", STAGEHAND_CLIENT_SECRET: "x", FOOTLIGHT_CLIENT_SECRET: "x", BACKSTAGE_CLIENT_SECRET: "x", PROSCENIUM_CLIENT_SECRET: "x" }); expect(env.VELVETCURTAIN_CLIENT_SECRET).toBeUndefined(); expect(env.STAGEHAND_CLIENT_SECRET).toBeUndefined(); expect(env.FOOTLIGHT_CLIENT_SECRET).toBeUndefined(); expect(env.BACKSTAGE_CLIENT_SECRET).toBeUndefined(); expect(env.PROSCENIUM_CLIENT_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CLIENT_SECRET: "x" }).NEW_VENDOR_CLIENT_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CLIENT_SECRETARY: "x" }).NEW_VENDOR_CLIENT_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CLIENT_SECRET: "x" }).CLIENT_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_client_secret: "x" }).vendor_client_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCLIENT_SECRET: "x" }).MYCLIENT_SECRET).toBe("x");
  });
});
