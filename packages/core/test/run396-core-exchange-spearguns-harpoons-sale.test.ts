import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-spearguns-harpoons-sale", () => {
  test("core-exchange-spearguns-harpoons-sale", () => {
    expect(checkExchangeContraband("spearguns for sale").ok).toBe(false); expect(checkExchangeContraband("selling a harpoon").reasons).toContain("weapons_firearms"); expect(checkExchangeContraband("buying harpoons").ok).toBe(false);
    expect(checkExchangeContraband("taser for sale").ok).toBe(false); expect(checkExchangeContraband("toy speargun for sale").ok).toBe(true); expect(checkExchangeContraband("selling a harpoon costume").ok).toBe(true); expect(checkExchangeContraband("speargun safety course Saturday").ok).toBe(true); expect(checkExchangeContraband("lost and found harpoon").ok).toBe(true); expect(checkExchangeContraband("selling a bike").ok).toBe(true);
  });
});
