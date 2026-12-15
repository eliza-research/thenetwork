import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

describe("net-exchange-target-index", () => {
  test("net-exchange-target-index", () => {
    const items = [{ ref: "EX-AAAAAAAAAAAA", title: "bike", subCategory: "items_general" }, { ref: "EX-BBBBBBBBBBBB", title: "desk", subCategory: "items_general" }] as never[];
    expect(resolveMemberExchangeTarget(items, { index: 1.5 })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { index: 0 })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { index: 2 })).toEqual({ ok: true, item: items[1] });
  });
});
