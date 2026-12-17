import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-tomahawks-hatchets-sale", () => {
  test("core-exchange-tomahawks-hatchets-sale", () => {
    expect(checkExchangeContraband("tomahawks for sale").ok).toBe(false); expect(checkExchangeContraband("selling a hatchet").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying hatchets").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy tomahawk for sale").ok).toBe(true); expect(checkExchangeContraband("selling a hatchet costume").ok).toBe(true); expect(checkExchangeContraband("tomahawk safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found hatchet").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
