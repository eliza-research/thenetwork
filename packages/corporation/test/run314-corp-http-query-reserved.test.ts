import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-http-query-reserved", () => {
  test("corp-http-query-reserved", () => {
    expect(appendCorpQueryParams("/x", { limit: 5, cursor: "abc", query: { limit: 999, cursor: "zzz", q: "y" } })).toBe("/x?limit=5&cursor=abc&q=y");
    expect(appendCorpQueryParams("/x", { query: { q: "y" } })).toBe("/x?q=y");
  });
});
