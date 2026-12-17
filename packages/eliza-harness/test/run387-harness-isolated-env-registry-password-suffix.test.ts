import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-registry-password-suffix", () => {
  test("harness-isolated-env-registry-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ARCHIVEVAULT_REGISTRY_PASSWORD: "x", INDEXCABINET_REGISTRY_PASSWORD: "x", RECORDSHELF_REGISTRY_PASSWORD: "x", CATALOGDRAWER_REGISTRY_PASSWORD: "x", LEDGERROOM_REGISTRY_PASSWORD: "x" }); expect(env.ARCHIVEVAULT_REGISTRY_PASSWORD).toBeUndefined(); expect(env.INDEXCABINET_REGISTRY_PASSWORD).toBeUndefined(); expect(env.RECORDSHELF_REGISTRY_PASSWORD).toBeUndefined(); expect(env.CATALOGDRAWER_REGISTRY_PASSWORD).toBeUndefined(); expect(env.LEDGERROOM_REGISTRY_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REGISTRY_PASSWORD: "x" }).NEW_VENDOR_REGISTRY_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REGISTRY_PASSWORDARY: "x" }).NEW_VENDOR_REGISTRY_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", REGISTRY_PASSWORD: "x" }).REGISTRY_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_registry_password: "x" }).vendor_registry_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYREGISTRY_PASSWORD: "x" }).MYREGISTRY_PASSWORD).toBe("x");
  });
});
