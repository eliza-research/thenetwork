import { describe, expect, test } from "vitest";
import { defaultExchangeTtlMs } from "../src/exchange.ts";

describe("net-exchange-ttl-mode-spelling", () => {
  test("net-exchange-ttl-mode-spelling", () => {
    expect(defaultExchangeTtlMs("items_general", " Free " as never)).toBe(72 * 3_600_000); expect(defaultExchangeTtlMs("items_general", "ISO" as never)).toBe(30 * 86_400_000);
    expect(defaultExchangeTtlMs("items_general", "offering" as never)).toBe(14 * 86_400_000);
  });
});
