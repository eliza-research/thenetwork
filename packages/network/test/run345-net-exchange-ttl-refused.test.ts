import { describe, expect, test } from "vitest";
import { defaultExchangeTtlMs } from "../src/exchange.ts";

describe("net-exchange-ttl-refused", () => {
  test("net-exchange-ttl-refused", () => {
    expect(defaultExchangeTtlMs("childcare_refused", "iso")).toBe(0);
    expect(defaultExchangeTtlMs("rideshare_refused", "free")).toBe(0);
    expect(defaultExchangeTtlMs("items_general", "free")).toBe(72 * 3_600_000);
  });
});
