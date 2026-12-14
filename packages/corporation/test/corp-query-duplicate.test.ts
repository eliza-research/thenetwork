import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("appendCorpQueryParams duplicate keys", () => {
  test("a param already in the path is replaced, not sent twice", () => {
    expect(appendCorpQueryParams("/deals?limit=5&cursor=a", { limit: 10, cursor: "b" })).toBe("/deals?limit=10&cursor=b");
    expect(appendCorpQueryParams("/deals?limit=5&limit=6", { query: { limit: 10 } })).toBe("/deals?limit=10");
  });

  test("unrelated existing params and fragments are kept", () => {
    expect(appendCorpQueryParams("/deals?a=1&limit=5#top", { limit: 10 })).toBe("/deals?a=1&limit=10#top");
    expect(appendCorpQueryParams("/deals?a=1", { limit: 5 })).toBe("/deals?a=1&limit=5");
    expect(appendCorpQueryParams("/deals", { limit: 5 })).toBe("/deals?limit=5");
  });
});
