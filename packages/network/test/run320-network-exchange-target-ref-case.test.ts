import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

describe("network-exchange-target-ref-case", () => {
  test("network-exchange-target-ref-case", () => {
    const listings = [{ ref: "EX-ABCDEFGHIJKL", title: "Bike", subCategory: "items_general" }];
    expect(resolveMemberExchangeTarget(listings as never, { ref: "ex-abcdefghijkl" })).toMatchObject({ ok: true });
    expect(resolveMemberExchangeTarget(listings as never, { ref: " EX-ABCDEFGHIJKL " })).toMatchObject({ ok: true });
    expect(resolveMemberExchangeTarget(listings as never, { ref: "EX-ABCDEFGHIJKL" })).toMatchObject({ ok: true });
  });
});
