import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-passwd-suffix", () => {
  test("harness-isolated-env-passwd-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", STUDIO_PASSWD: "x", WORKSHOP_PASSWD: "x", ATELIER_PASSWD: "x", FOUNDRY_PASSWD: "x", PRESSROOM_PASSWD: "x" }); expect(env.STUDIO_PASSWD).toBeUndefined(); expect(env.WORKSHOP_PASSWD).toBeUndefined(); expect(env.ATELIER_PASSWD).toBeUndefined(); expect(env.FOUNDRY_PASSWD).toBeUndefined(); expect(env.PRESSROOM_PASSWD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSWD: "x" }).NEW_VENDOR_PASSWD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSWDARY: "x" }).NEW_VENDOR_PASSWDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PASSWD: "x" }).PASSWD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_passwd: "x" }).vendor_passwd).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPASSWD: "x" }).MYPASSWD).toBe("x");
  });
});
