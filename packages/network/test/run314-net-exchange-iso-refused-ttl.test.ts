import { describe, expect, test } from "vitest";
import { defaultExchangeTtlMs } from "../src/exchange.ts";

describe("net-exchange-iso-refused-ttl", () => {
  test("net-exchange-iso-refused-ttl", () => {
    expect(defaultExchangeTtlMs("childcare_refused", "iso")).toBe(0);
    expect(defaultExchangeTtlMs("rideshare_refused", "iso")).toBe(0);
    expect(defaultExchangeTtlMs("items_general", "iso")).toBe(30 * 86_400_000);
  });
});
