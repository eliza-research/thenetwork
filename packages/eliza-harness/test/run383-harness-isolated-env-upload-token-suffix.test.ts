import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-upload-token-suffix", () => {
  test("harness-isolated-env-upload-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", LOADINGDOCK_UPLOAD_TOKEN: "x", FREIGHTELEVATOR_UPLOAD_TOKEN: "x", CARGOCRANE_UPLOAD_TOKEN: "x", FORKLIFT_UPLOAD_TOKEN: "x", PALLETJACK_UPLOAD_TOKEN: "x" }); expect(env.LOADINGDOCK_UPLOAD_TOKEN).toBeUndefined(); expect(env.FREIGHTELEVATOR_UPLOAD_TOKEN).toBeUndefined(); expect(env.CARGOCRANE_UPLOAD_TOKEN).toBeUndefined(); expect(env.FORKLIFT_UPLOAD_TOKEN).toBeUndefined(); expect(env.PALLETJACK_UPLOAD_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_UPLOAD_TOKEN: "x" }).NEW_VENDOR_UPLOAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_UPLOAD_TOKENARY: "x" }).NEW_VENDOR_UPLOAD_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", UPLOAD_TOKEN: "x" }).UPLOAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_upload_token: "x" }).vendor_upload_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYUPLOAD_TOKEN: "x" }).MYUPLOAD_TOKEN).toBe("x");
  });
});
