import { describe, expect, test } from "vitest";
import { exchangeStatusLabel } from "../src/exchange.ts";

describe("net-exchange-status-label-unknown", () => {
  test("net-exchange-status-label-unknown", () => {
    expect(exchangeStatusLabel("archived" as never)).toBe("closed");
    expect(exchangeStatusLabel("active")).toBe("active");
    expect(exchangeStatusLabel("removed_safety")).toBe("removed");
  });
});
