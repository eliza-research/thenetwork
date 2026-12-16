import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-download-token-suffix", () => {
  test("harness-isolated-env-download-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", MAILSLOT_DOWNLOAD_TOKEN: "x", PARCELLOCKER_DOWNLOAD_TOKEN: "x", DELIVERYVAN_DOWNLOAD_TOKEN: "x", POSTBOX_DOWNLOAD_TOKEN: "x", COURIERBAG_DOWNLOAD_TOKEN: "x" }); expect(env.MAILSLOT_DOWNLOAD_TOKEN).toBeUndefined(); expect(env.PARCELLOCKER_DOWNLOAD_TOKEN).toBeUndefined(); expect(env.DELIVERYVAN_DOWNLOAD_TOKEN).toBeUndefined(); expect(env.POSTBOX_DOWNLOAD_TOKEN).toBeUndefined(); expect(env.COURIERBAG_DOWNLOAD_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DOWNLOAD_TOKEN: "x" }).NEW_VENDOR_DOWNLOAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DOWNLOAD_TOKENARY: "x" }).NEW_VENDOR_DOWNLOAD_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DOWNLOAD_TOKEN: "x" }).DOWNLOAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_download_token: "x" }).vendor_download_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDOWNLOAD_TOKEN: "x" }).MYDOWNLOAD_TOKEN).toBe("x");
  });
});
