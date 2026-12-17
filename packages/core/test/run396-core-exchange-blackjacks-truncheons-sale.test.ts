import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-blackjacks-truncheons-sale", () => {
  test("core-exchange-blackjacks-truncheons-sale", () => {
    expect(checkExchangeContraband("blackjacks for sale").ok).toBe(false); expect(checkExchangeContraband("selling a truncheon").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying truncheons").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy blackjack for sale").ok).toBe(true); expect(checkExchangeContraband("selling a truncheon costume").ok).toBe(true); expect(checkExchangeContraband("blackjack safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found truncheon").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
