import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-http-query-trailing-sep", () => {
  test("corp-http-query-trailing-sep", () => {
    expect(appendCorpQueryParams("/x?", { limit: 2 })).toBe("/x?limit=2");
    expect(appendCorpQueryParams("/x?y=1&", { limit: 2 })).toBe("/x?y=1&limit=2");
  });
});
