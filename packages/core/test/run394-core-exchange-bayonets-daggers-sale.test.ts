import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-bayonets-daggers-sale", () => {
  test("core-exchange-bayonets-daggers-sale", () => {
    expect(checkExchangeContraband("bayonets for sale").ok).toBe(false); expect(checkExchangeContraband("selling a dagger").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying daggers").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy bayonet for sale").ok).toBe(true); expect(checkExchangeContraband("selling a dagger costume").ok).toBe(true); expect(checkExchangeContraband("bayonet safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found dagger").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
