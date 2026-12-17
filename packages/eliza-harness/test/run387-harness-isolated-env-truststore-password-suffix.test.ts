import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-truststore-password-suffix", () => {
  test("harness-isolated-env-truststore-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PINEANCHOR_TRUSTSTORE_PASSWORD: "x", SLATEBRIDGE_TRUSTSTORE_PASSWORD: "x", AMBERSEAL_TRUSTSTORE_PASSWORD: "x", IVORYGATE_TRUSTSTORE_PASSWORD: "x", CORALHARBOR_TRUSTSTORE_PASSWORD: "x" }); expect(env.PINEANCHOR_TRUSTSTORE_PASSWORD).toBeUndefined(); expect(env.SLATEBRIDGE_TRUSTSTORE_PASSWORD).toBeUndefined(); expect(env.AMBERSEAL_TRUSTSTORE_PASSWORD).toBeUndefined(); expect(env.IVORYGATE_TRUSTSTORE_PASSWORD).toBeUndefined(); expect(env.CORALHARBOR_TRUSTSTORE_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TRUSTSTORE_PASSWORD: "x" }).NEW_VENDOR_TRUSTSTORE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TRUSTSTORE_PASSWORDARY: "x" }).NEW_VENDOR_TRUSTSTORE_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", TRUSTSTORE_PASSWORD: "x" }).TRUSTSTORE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_truststore_password: "x" }).vendor_truststore_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYTRUSTSTORE_PASSWORD: "x" }).MYTRUSTSTORE_PASSWORD).toBe("x");
  });
});
