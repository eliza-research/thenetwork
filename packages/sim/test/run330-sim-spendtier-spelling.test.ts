import { describe, expect, test } from "vitest";
import { spendTierIndex } from "../src/strata-shared.ts";

describe("sim-spendtier-spelling", () => {
  test("sim-spendtier-spelling", () => {
    expect(spendTierIndex(" High " as never)).toBe(3); expect(spendTierIndex("FREE" as never)).toBe(0);
    expect(spendTierIndex("moderate")).toBe(2); expect(spendTierIndex("bogus" as never)).toBe(2); expect(spendTierIndex("unconstrained")).toBe(4);
  });
});
