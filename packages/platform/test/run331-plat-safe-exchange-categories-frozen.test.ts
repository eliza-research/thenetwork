import { describe, expect, test } from "vitest";
import { SAFE_LOCAL_EXCHANGE_CATEGORIES } from "../src/external-recs/local-exchange.ts";

describe("plat-safe-exchange-categories-frozen", () => {
  test("plat-safe-exchange-categories-frozen", () => {
    expect(Object.isFrozen(SAFE_LOCAL_EXCHANGE_CATEGORIES)).toBe(true); expect(Object.values(SAFE_LOCAL_EXCHANGE_CATEGORIES).every(spec => Object.isFrozen(spec))).toBe(true);
    expect(SAFE_LOCAL_EXCHANGE_CATEGORIES.housing?.code).toBe("apa");
  });
});
