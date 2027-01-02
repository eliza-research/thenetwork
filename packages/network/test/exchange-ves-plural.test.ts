import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

const items = [
  { ref: "EX-AAAAAAAAAAAA", title: "Knife set", subCategory: "items_general" as const },
  { ref: "EX-BBBBBBBBBBBB", title: "Wooden shelves", subCategory: "items_general" as const },
  { ref: "EX-CCCCCCCCCCCC", title: "Baby clothes bundle", subCategory: "items_general" as const },
];

describe("resolveMemberExchangeTarget f/fe to ves plurals", () => {
  test("a ves plural query matches the singular title and vice versa", () => {
    expect(resolveMemberExchangeTarget(items, { query: "knives" })).toMatchObject({ ok: true, item: { ref: "EX-AAAAAAAAAAAA" } });
    expect(resolveMemberExchangeTarget(items, { query: "shelf" })).toMatchObject({ ok: true, item: { ref: "EX-BBBBBBBBBBBB" } });
    expect(resolveMemberExchangeTarget(items, { query: "shelves" })).toMatchObject({ ok: true, item: { ref: "EX-BBBBBBBBBBBB" } });
  });

  test("existing plurals and unrelated queries are unchanged", () => {
    expect(resolveMemberExchangeTarget(items, { query: "babies clothes" })).toMatchObject({ ok: true, item: { ref: "EX-CCCCCCCCCCCC" } });
    expect(resolveMemberExchangeTarget(items, { query: "bicycle" })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { query: "gloves" })).toEqual({ ok: false, reason: "not_found" });
  });
});
