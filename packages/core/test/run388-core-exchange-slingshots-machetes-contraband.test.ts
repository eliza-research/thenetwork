import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-slingshots-machetes-contraband", () => {
  test("core-exchange-slingshots-machetes-contraband", () => {
    expect(checkExchangeContraband("slingshots for sale").ok).toBe(false); expect(checkExchangeContraband("machete for sale").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
