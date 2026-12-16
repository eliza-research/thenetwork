import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-client-token-suffix", () => {
  test("harness-isolated-env-client-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FRONTDESK_CLIENT_TOKEN: "x", RECEPTION_CLIENT_TOKEN: "x", CONCIERGE_CLIENT_TOKEN: "x", VALETSTAND_CLIENT_TOKEN: "x", BELLHOP_CLIENT_TOKEN: "x" }); expect(env.FRONTDESK_CLIENT_TOKEN).toBeUndefined(); expect(env.RECEPTION_CLIENT_TOKEN).toBeUndefined(); expect(env.CONCIERGE_CLIENT_TOKEN).toBeUndefined(); expect(env.VALETSTAND_CLIENT_TOKEN).toBeUndefined(); expect(env.BELLHOP_CLIENT_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CLIENT_TOKEN: "x" }).NEW_VENDOR_CLIENT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CLIENT_TOKENARY: "x" }).NEW_VENDOR_CLIENT_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CLIENT_TOKEN: "x" }).CLIENT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_client_token: "x" }).vendor_client_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCLIENT_TOKEN: "x" }).MYCLIENT_TOKEN).toBe("x");
  });
});
