import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-scimitars-cutlasses-sale", () => {
  test("core-exchange-scimitars-cutlasses-sale", () => {
    expect(checkExchangeContraband("scimitars for sale").ok).toBe(false); expect(checkExchangeContraband("selling a cutlasse").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying cutlasses").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy scimitar for sale").ok).toBe(true); expect(checkExchangeContraband("selling a cutlasse costume").ok).toBe(true); expect(checkExchangeContraband("scimitar safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found cutlasse").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
