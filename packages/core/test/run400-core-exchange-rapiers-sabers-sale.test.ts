import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-rapiers-sabers-sale", () => {
  test("core-exchange-rapiers-sabers-sale", () => {
    expect(checkExchangeContraband("rapiers for sale").ok).toBe(false); expect(checkExchangeContraband("selling a saber").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying sabers").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy rapier for sale").ok).toBe(true); expect(checkExchangeContraband("selling a saber costume").ok).toBe(true); expect(checkExchangeContraband("rapier safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found saber").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
