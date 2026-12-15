import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-query-padded-cursor", () => {
  test("corp-query-padded-cursor", () => {
    expect(appendCorpQueryParams("/rows", { cursor: " abc " })).toBe("/rows?cursor=abc");
    expect(appendCorpQueryParams("/rows", { cursor: "   " })).toBe("/rows");
    expect(appendCorpQueryParams("/rows", { cursor: "abc" })).toBe("/rows?cursor=abc");
  });
});
