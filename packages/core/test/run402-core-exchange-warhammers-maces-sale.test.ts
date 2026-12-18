import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-warhammers-maces-sale", () => {
  test("core-exchange-warhammers-maces-sale", () => {
    expect(checkExchangeContraband("warhammers for sale").ok).toBe(false); expect(checkExchangeContraband("selling a mace").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying maces").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy warhammer for sale").ok).toBe(true); expect(checkExchangeContraband("selling a mace costume").ok).toBe(true); expect(checkExchangeContraband("warhammer safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found mace").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("selling warhammer safety course").ok).toBe(true); expect(checkExchangeContraband("selling a mace spice").ok).toBe(true); expect(checkExchangeContraband("mace seasoning for sale").ok).toBe(true);
  });
});
