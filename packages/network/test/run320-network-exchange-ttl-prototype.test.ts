import { describe, expect, test } from "vitest";
import { defaultExchangeTtlMs } from "../src/exchange.ts";

describe("network-exchange-ttl-prototype", () => {
  test("network-exchange-ttl-prototype", () => {
    expect(defaultExchangeTtlMs("constructor" as never, "offer" as never)).toBe(14 * 86_400_000);
    expect(defaultExchangeTtlMs("toString" as never, "offer" as never)).toBe(14 * 86_400_000);
  });
});
