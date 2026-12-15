import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-fireworks-lockpicks", () => {
  test("core-exchange-fireworks-lockpicks", () => {
    { expect(checkExchangeContraband("fireworks for sale").ok).toBe(false); expect(checkExchangeContraband("selling lockpicks").ok).toBe(false); expect(checkExchangeContraband("lock pick set, barely used").ok).toBe(false); expect(checkExchangeContraband("shoplifted goods, cheap").ok).toBe(false); }
    { expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("fireworks show tickets").ok).toBe(true); }
  });
});
