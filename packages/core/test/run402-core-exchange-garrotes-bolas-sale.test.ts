import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-garrotes-bolas-sale", () => {
  test("core-exchange-garrotes-bolas-sale", () => {
    expect(checkExchangeContraband("garrotes for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bola").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying bolas").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy garrote for sale").ok).toBe(true); expect(checkExchangeContraband("selling a bola costume").ok).toBe(true); expect(checkExchangeContraband("garrote safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found bola").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
