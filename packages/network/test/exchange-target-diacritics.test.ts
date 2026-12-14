import { describe, expect, test } from "vitest";
import { resolveMemberExchangeTarget } from "../src/exchange.ts";

const items = [
  { ref: "EX-AAAAAAAAAAAA", title: "Café table", subCategory: "items_general" },
  { ref: "EX-BBBBBBBBBBBB", title: "Bike", subCategory: "items_general" },
] as const;

describe("resolveMemberExchangeTarget diacritic folding", () => {
  test("accented and unaccented spellings match each other", () => {
    expect(resolveMemberExchangeTarget(items, { query: "cafe table" })).toEqual({ ok: true, item: items[0] });
    expect(resolveMemberExchangeTarget(items, { query: "café table" })).toEqual({ ok: true, item: items[0] });
    expect(resolveMemberExchangeTarget(items, { query: "bike" })).toEqual({ ok: true, item: items[1] });
  });

  test("unrelated queries still do not match", () => {
    expect(resolveMemberExchangeTarget(items, { query: "sofa" })).toEqual({ ok: false, reason: "not_found" });
  });
});
