import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

describe("net-exchange-ref-case", () => {
  test("net-exchange-ref-case", () => {
    const items = [{ ref: "EX-ABCDEFGHIJKL", title: "Bike", subCategory: "items_general" }] as never;
    expect(resolveMemberExchangeTarget(items, { ref: "ex-abcdefghijkl" })).toMatchObject({ ok: true });
    expect(resolveMemberExchangeTarget(items, { ref: "EX-ABCDEFGHIJKM" })).toMatchObject({ ok: false, reason: "not_found" });
  });
});
