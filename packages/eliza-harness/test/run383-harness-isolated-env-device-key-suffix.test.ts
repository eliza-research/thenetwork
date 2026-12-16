import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-device-key-suffix", () => {
  test("harness-isolated-env-device-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", POCKETWATCH_DEVICE_KEY: "x", DESKLAMP_DEVICE_KEY: "x", TYPEWRITER_DEVICE_KEY: "x", RECORDPLAYER_DEVICE_KEY: "x", FILMCAMERA_DEVICE_KEY: "x" }); expect(env.POCKETWATCH_DEVICE_KEY).toBeUndefined(); expect(env.DESKLAMP_DEVICE_KEY).toBeUndefined(); expect(env.TYPEWRITER_DEVICE_KEY).toBeUndefined(); expect(env.RECORDPLAYER_DEVICE_KEY).toBeUndefined(); expect(env.FILMCAMERA_DEVICE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEVICE_KEY: "x" }).NEW_VENDOR_DEVICE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEVICE_KEYARY: "x" }).NEW_VENDOR_DEVICE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DEVICE_KEY: "x" }).DEVICE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_device_key: "x" }).vendor_device_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDEVICE_KEY: "x" }).MYDEVICE_KEY).toBe("x");
  });
});
