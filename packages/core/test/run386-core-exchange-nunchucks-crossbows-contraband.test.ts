import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-nunchucks-crossbows-contraband", () => {
  test("core-exchange-nunchucks-crossbows-contraband", () => {
    expect(checkExchangeContraband("nunchucks for sale").ok).toBe(false); expect(checkExchangeContraband("crossbow for sale").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
