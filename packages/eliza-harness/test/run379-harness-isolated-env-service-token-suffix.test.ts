import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-service-token-suffix", () => {
  test("harness-isolated-env-service-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TOOLCRIB_SERVICE_TOKEN: "x", WORKBENCH_SERVICE_TOKEN: "x", SERVICECART_SERVICE_TOKEN: "x", PARTSBIN_SERVICE_TOKEN: "x", GREASEGUN_SERVICE_TOKEN: "x" }); expect(env.TOOLCRIB_SERVICE_TOKEN).toBeUndefined(); expect(env.WORKBENCH_SERVICE_TOKEN).toBeUndefined(); expect(env.SERVICECART_SERVICE_TOKEN).toBeUndefined(); expect(env.PARTSBIN_SERVICE_TOKEN).toBeUndefined(); expect(env.GREASEGUN_SERVICE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_TOKEN: "x" }).NEW_VENDOR_SERVICE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_TOKENARY: "x" }).NEW_VENDOR_SERVICE_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_TOKEN: "x" }).SERVICE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_service_token: "x" }).vendor_service_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSERVICE_TOKEN: "x" }).MYSERVICE_TOKEN).toBe("x");
  });
});
