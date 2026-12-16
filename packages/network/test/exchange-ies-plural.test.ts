import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

const items = [
  { ref: "EX-AAAAAAAAAAAA", title: "Cities guide book", subCategory: "items_general" as const },
  { ref: "EX-BBBBBBBBBBBB", title: "Baby clothes bundle", subCategory: "items_general" as const },
];

describe("resolveMemberExchangeTarget y/ies plurals", () => {
  test("a singular query matches the ies plural title and vice versa", () => {
    expect(resolveMemberExchangeTarget(items, { query: "city guide" })).toMatchObject({ ok: true, item: { ref: "EX-AAAAAAAAAAAA" } });
    expect(resolveMemberExchangeTarget(items, { query: "babies clothes" })).toMatchObject({ ok: true, item: { ref: "EX-BBBBBBBBBBBB" } });
  });

  test("an unrelated query still finds nothing", () => {
    expect(resolveMemberExchangeTarget(items, { query: "bicycle" })).toEqual({ ok: false, reason: "not_found" });
  });
});
