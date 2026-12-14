import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-http-query-param-duplication", () => {
  test("corp-http-query-param-duplication", () => {
    expect(appendCorpQueryParams("/roles?limit=5&foo=1", { limit: 10 })).toBe("/roles?foo=1&limit=10"); expect(appendCorpQueryParams("/roles?cursor=old", { cursor: "new" })).toBe("/roles?cursor=new");
    expect(appendCorpQueryParams("/roles", { limit: 10 })).toBe("/roles?limit=10"); expect(appendCorpQueryParams("/roles?foo=1", { limit: 10 })).toBe("/roles?foo=1&limit=10");
  });
});
