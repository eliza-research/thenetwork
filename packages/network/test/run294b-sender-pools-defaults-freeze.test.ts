import { describe, expect, test } from "vitest";
import { assertBrandSenderFirewall, DEFAULT_BRAND_SENDER_POOLS } from "../src/transport/router.ts";

describe("default sender pools are frozen", () => {
  test("a default pool credential cannot be rewritten through the export", () => {
    expect(Object.isFrozen(DEFAULT_BRAND_SENDER_POOLS)).toBe(true);
    for (const pool of Object.values(DEFAULT_BRAND_SENDER_POOLS)) expect(Object.isFrozen(pool)).toBe(true);
    try { DEFAULT_BRAND_SENDER_POOLS.slop.phoneNumber = "+19995550199"; } catch { /* frozen */ }
    expect(DEFAULT_BRAND_SENDER_POOLS.slop.phoneNumber).toBe("+12125550102");
    expect(() => assertBrandSenderFirewall(DEFAULT_BRAND_SENDER_POOLS)).not.toThrow();
  });
});
