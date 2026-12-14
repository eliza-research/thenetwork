import { describe, expect, test } from "vitest";
import { exchangeStatusLabel } from "../src/exchange.ts";

describe("net-exchange-status-unknown-label", () => {
  test("net-exchange-status-unknown-label", () => {
    expect(exchangeStatusLabel("mystery" as never)).toBe("unknown");
    expect(exchangeStatusLabel("active")).toBe("active"); expect(exchangeStatusLabel("removed_safety")).toBe("removed");
  });
});
