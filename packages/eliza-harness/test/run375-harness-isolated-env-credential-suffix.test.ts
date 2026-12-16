import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-credential-suffix", () => {
  test("harness-isolated-env-credential-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BASTION_CREDENTIAL: "x", JUMPBOX_CREDENTIAL: "x", RELAY_CREDENTIAL: "x", TUNNEL_CREDENTIAL: "x", PROXY_CREDENTIAL: "x" }); expect(env.BASTION_CREDENTIAL).toBeUndefined(); expect(env.JUMPBOX_CREDENTIAL).toBeUndefined(); expect(env.RELAY_CREDENTIAL).toBeUndefined(); expect(env.TUNNEL_CREDENTIAL).toBeUndefined(); expect(env.PROXY_CREDENTIAL).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CREDENTIAL: "x" }).NEW_VENDOR_CREDENTIAL).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CREDENTIALARY: "x" }).NEW_VENDOR_CREDENTIALARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CREDENTIAL: "x" }).CREDENTIAL).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_credential: "x" }).vendor_credential).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCREDENTIAL: "x" }).MYCREDENTIAL).toBe("x");
  });
});
