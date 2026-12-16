import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-service-key-suffix", () => {
  test("harness-isolated-env-service-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SIGNET_SERVICE_KEY: "x", SEAL_SERVICE_KEY: "x", NOTARY_SERVICE_KEY: "x", EMBLEM_SERVICE_KEY: "x", CREST_SERVICE_KEY: "x" }); expect(env.SIGNET_SERVICE_KEY).toBeUndefined(); expect(env.SEAL_SERVICE_KEY).toBeUndefined(); expect(env.NOTARY_SERVICE_KEY).toBeUndefined(); expect(env.EMBLEM_SERVICE_KEY).toBeUndefined(); expect(env.CREST_SERVICE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_KEY: "x" }).NEW_VENDOR_SERVICE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_KEYARY: "x" }).NEW_VENDOR_SERVICE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_KEY: "x" }).SERVICE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_service_key: "x" }).vendor_service_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSERVICE_KEY: "x" }).MYSERVICE_KEY).toBe("x");
  });
});
