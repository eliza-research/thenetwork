import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-katanas-shurikens-sale", () => {
  test("core-exchange-katanas-shurikens-sale", () => {
    expect(checkExchangeContraband("katanas for sale").ok).toBe(false); expect(checkExchangeContraband("selling a shuriken").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying shurikens").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy katana for sale").ok).toBe(true); expect(checkExchangeContraband("selling a shuriken costume").ok).toBe(true); expect(checkExchangeContraband("katana safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found shuriken").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
