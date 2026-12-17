import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-slingshots-machetes-contraband", () => {
  test("core-exchange-slingshots-machetes-contraband", () => {
    expect(checkExchangeContraband("slingshots for sale").ok).toBe(false); expect(checkExchangeContraband("machete for sale").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("machete safety course this weekend").ok).toBe(true); expect(checkExchangeContraband("lost and found: a machete near the trail").ok).toBe(true); expect(checkExchangeContraband("slingshot repair workshop").ok).toBe(true); expect(checkExchangeContraband("selling a machete").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buy a slingshot").ok).toBe(false);
  });
});
