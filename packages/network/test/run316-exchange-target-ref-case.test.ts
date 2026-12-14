import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

describe("exchange-target-ref-case", () => {
  test("exchange-target-ref-case", () => {
    const items = [{ ref: "EX-ABCDEFGHIJKL", title: "Bike", subCategory: "items_general" }] as never;
    expect(resolveMemberExchangeTarget(items, { ref: " ex-abcdefghijkl " }).ok).toBe(true);
  });
});
