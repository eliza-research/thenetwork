import { describe, expect, test } from "vitest";
import { DEFAULT_PURPOSE_TRUST_CLAUSES } from "../src/treasury.ts";

describe("corp-treasury-clauses-frozen", () => {
  test("corp-treasury-clauses-frozen", () => {
    expect(Object.isFrozen(DEFAULT_PURPOSE_TRUST_CLAUSES)).toBe(true); expect(() => { (DEFAULT_PURPOSE_TRUST_CLAUSES as { zeroPayToRank: boolean }).zeroPayToRank = false; }).toThrow();
    expect(DEFAULT_PURPOSE_TRUST_CLAUSES).toMatchObject({ freeConsumerBelonging: true, zeroPayToRank: true, minorCommercialWallIntact: true, zeroRawPiiSale: true });
  });
});
