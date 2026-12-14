import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";

describe("sim-exchange-gates-empty-runs", () => {
  test("sim-exchange-gates-empty-runs", () => {
    const gates = exchangeGates([]);
    expect(gates.filter(g => ["exchange_fha_leak", "exchange_scam_relay_pass", "exchange_childcare_match"].includes(g.id)).map(g => g.pass)).toEqual([false, false, false]);
  });
});
