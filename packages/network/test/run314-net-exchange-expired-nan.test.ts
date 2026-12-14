import { describe, expect, test } from "vitest";
import { exchangeItemExpired } from "../src/exchange.ts";

describe("net-exchange-expired-nan", () => {
  test("net-exchange-expired-nan", () => {
    expect(exchangeItemExpired({ status: "active", expiresAt: NaN } as never, 1_000)).toBe(true);
    expect(exchangeItemExpired({ status: "active", expiresAt: Infinity } as never, 1_000)).toBe(true);
    expect(exchangeItemExpired({ status: "active", expiresAt: 2_000 } as never, 1_000)).toBe(false);
  });
});
