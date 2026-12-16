import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("core-exchange-stolen-catalytic-converters", () => {
  test("core-exchange-stolen-catalytic-converters", () => {
    expect(checkExchangeContraband("stolen catalytic converters for sale").ok).toBe(false); expect(checkExchangeContraband("boosted merchandise, cheap").ok).toBe(false); expect(checkExchangeContraband("stolen car parts").ok).toBe(false);
    expect(checkExchangeContraband("selling a bike, barely used").ok).toBe(true); expect(checkExchangeContraband("catalytic converter, new in box").ok).toBe(true);
  });
});
