import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-http-limit-nonpositive", () => {
  test("corp-http-limit-nonpositive", () => {
    expect(appendCorpQueryParams("/roles", { limit: 0 })).toBe("/roles");
    expect(appendCorpQueryParams("/roles", { limit: -5 })).toBe("/roles");
    expect(appendCorpQueryParams("/roles", { limit: 25 })).toBe("/roles?limit=25");
  });
});
