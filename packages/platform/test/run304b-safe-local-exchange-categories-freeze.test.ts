import { describe, expect, test } from "vitest";
import { SAFE_LOCAL_EXCHANGE_CATEGORIES } from "../src/external-recs/local-exchange.ts";

describe("safe local exchange categories freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SAFE_LOCAL_EXCHANGE_CATEGORIES)).toBe(true);
    expect(Object.isFrozen(SAFE_LOCAL_EXCHANGE_CATEGORIES.housing)).toBe(true);
    expect(() => (SAFE_LOCAL_EXCHANGE_CATEGORIES.housing as { code: string }).code = "cas").toThrow();
    expect(SAFE_LOCAL_EXCHANGE_CATEGORIES.housing?.code).toBe("apa");
  });
});
