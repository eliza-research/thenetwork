import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-longbows-flails-sale", () => {
  test("core-exchange-longbows-flails-sale", () => {
    expect(checkExchangeContraband("longbows for sale").ok).toBe(false); expect(checkExchangeContraband("selling a flail").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying flails").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy longbow for sale").ok).toBe(true); expect(checkExchangeContraband("selling a flail costume").ok).toBe(true); expect(checkExchangeContraband("longbow safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found flail").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("selling a flail mower").ok).toBe(true); expect(checkExchangeContraband("selling a flail thresher").ok).toBe(true); expect(checkExchangeContraband("flail mower for sale").ok).toBe(true);
  });
});
