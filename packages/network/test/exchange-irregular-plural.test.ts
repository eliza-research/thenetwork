import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

const items = [
  { ref: "EX-AAAAAAAAAAAA", title: "Child bike seat", subCategory: "items_general" as const },
  { ref: "EX-BBBBBBBBBBBB", title: "Wireless mouse", subCategory: "items_general" as const },
  { ref: "EX-CCCCCCCCCCCC", title: "Women winter coat", subCategory: "items_general" as const },
  { ref: "EX-DDDDDDDDDDDD", title: "Baby clothes bundle", subCategory: "items_general" as const },
];

describe("resolveMemberExchangeTarget irregular plurals", () => {
  test("an irregular plural query matches the singular title and vice versa", () => {
    expect(resolveMemberExchangeTarget(items, { query: "children bike" })).toMatchObject({ ok: true, item: { ref: "EX-AAAAAAAAAAAA" } });
    expect(resolveMemberExchangeTarget(items, { query: "mice" })).toMatchObject({ ok: true, item: { ref: "EX-BBBBBBBBBBBB" } });
    expect(resolveMemberExchangeTarget(items, { query: "woman coat" })).toMatchObject({ ok: true, item: { ref: "EX-CCCCCCCCCCCC" } });
  });

  test("existing plurals and unrelated queries are unchanged", () => {
    expect(resolveMemberExchangeTarget(items, { query: "babies clothes" })).toMatchObject({ ok: true, item: { ref: "EX-DDDDDDDDDDDD" } });
    expect(resolveMemberExchangeTarget(items, { query: "bicycle" })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { query: "gloves" })).toEqual({ ok: false, reason: "not_found" });
  });
});
