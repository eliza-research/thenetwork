import { describe, expect, test } from "vitest";
import { EXCHANGE_TTL_MS } from "../src/exchange.ts";

describe("net-exchange-ttl-table-frozen", () => {
  test("net-exchange-ttl-table-frozen", () => {
    expect(Object.isFrozen(EXCHANGE_TTL_MS)).toBe(true);
    expect(EXCHANGE_TTL_MS.items_general).toBe(14 * 86_400_000); expect(EXCHANGE_TTL_MS.childcare_refused).toBe(0);
  });
});
