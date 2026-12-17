import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-macaws-cockatoos-for-sale", () => {
  test("core-exchange-macaws-cockatoos-for-sale", () => {
    expect(checkExchangeContraband("macaws for sale").ok).toBe(false); expect(checkExchangeContraband("cockatoos for sale").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("puppies for sale").ok).toBe(false); expect(checkExchangeContraband("macaws at the park").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
    expect(checkExchangeContraband("macaw for sale").ok).toBe(false); expect(checkExchangeContraband("cockatoo for sale").ok).toBe(false); expect(checkExchangeContraband("selling a macaw").ok).toBe(false); expect(checkExchangeContraband("selling a cockatoo").ok).toBe(false); expect(checkExchangeContraband("selling a macaw costume").ok).toBe(true);
  });
});
