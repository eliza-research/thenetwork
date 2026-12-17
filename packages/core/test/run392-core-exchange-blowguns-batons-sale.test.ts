import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-blowguns-batons-sale", () => {
  test("core-exchange-blowguns-batons-sale", () => {
    expect(checkExchangeContraband("blowguns for sale").ok).toBe(false); expect(checkExchangeContraband("selling a baton").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying batons").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("blowgun safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found baton").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("selling a relay baton").ok).toBe(true); expect(checkExchangeContraband("cheer baton for sale").ok).toBe(true); expect(checkExchangeContraband("conductor's baton for sale").ok).toBe(true); expect(checkExchangeContraband("majorette batons for sale").ok).toBe(true);
  });
});
