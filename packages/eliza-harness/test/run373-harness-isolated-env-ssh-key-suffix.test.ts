import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ssh-key-suffix", () => {
  test("harness-isolated-env-ssh-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BASTION_SSH_KEY: "x", JUMPBOX_SSH_KEY: "x", RELAY_SSH_KEY: "x", TUNNEL_SSH_KEY: "x", PROXY_SSH_KEY: "x" }); expect(env.BASTION_SSH_KEY).toBeUndefined(); expect(env.JUMPBOX_SSH_KEY).toBeUndefined(); expect(env.RELAY_SSH_KEY).toBeUndefined(); expect(env.TUNNEL_SSH_KEY).toBeUndefined(); expect(env.PROXY_SSH_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_KEY: "x" }).NEW_VENDOR_SSH_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_KEYARY: "x" }).NEW_VENDOR_SSH_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SSH_KEY: "x" }).SSH_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_ssh_key: "x" }).vendor_ssh_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYSSH_KEY: "x" }).MYSSH_KEY).toBe("x");
  });
});
