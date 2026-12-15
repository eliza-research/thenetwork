import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-push-keys", () => {
  test("harness-isolated-env-push-keys", () => {
    for (const k of ["FCM_SERVER_KEY", "APNS_AUTH_KEY", "ONESIGNAL_API_KEY", "EXPO_ACCESS_TOKEN", "PUSHER_SECRET"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["FCM_SERVER_KEY", "APNS_AUTH_KEY", "ONESIGNAL_API_KEY", "EXPO_ACCESS_TOKEN", "PUSHER_SECRET"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["FCM_SERVER_KEY", "APNS_AUTH_KEY", "ONESIGNAL_API_KEY", "EXPO_ACCESS_TOKEN", "PUSHER_SECRET"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
