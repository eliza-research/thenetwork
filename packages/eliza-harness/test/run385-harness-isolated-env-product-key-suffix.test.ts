import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-product-key-suffix", () => {
  test("harness-isolated-env-product-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CEDARCRATE_PRODUCT_KEY: "x", TINLUNCHBOX_PRODUCT_KEY: "x", GLASSJAR_PRODUCT_KEY: "x", WOVENBASKET_PRODUCT_KEY: "x", CLAYPITCHER_PRODUCT_KEY: "x" }); expect(env.CEDARCRATE_PRODUCT_KEY).toBeUndefined(); expect(env.TINLUNCHBOX_PRODUCT_KEY).toBeUndefined(); expect(env.GLASSJAR_PRODUCT_KEY).toBeUndefined(); expect(env.WOVENBASKET_PRODUCT_KEY).toBeUndefined(); expect(env.CLAYPITCHER_PRODUCT_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRODUCT_KEY: "x" }).NEW_VENDOR_PRODUCT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRODUCT_KEYARY: "x" }).NEW_VENDOR_PRODUCT_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PRODUCT_KEY: "x" }).PRODUCT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_product_key: "x" }).vendor_product_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPRODUCT_KEY: "x" }).MYPRODUCT_KEY).toBe("x");
  });
});
