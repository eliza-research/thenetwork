import { expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

test("a non-finite query value is omitted, not sent as NaN or Infinity", () => {
  expect(appendCorpQueryParams("/items", { query: { score: Number.NaN, cap: Number.POSITIVE_INFINITY, page: 2 } })).toBe("/items?page=2");
  expect(appendCorpQueryParams("/items", { query: { score: 1.5, live: true } })).toBe("/items?score=1.5&live=true");
});
