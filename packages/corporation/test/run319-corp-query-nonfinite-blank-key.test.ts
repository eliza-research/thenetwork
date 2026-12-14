import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-query-nonfinite-blank-key", () => {
  test("corp-query-nonfinite-blank-key", () => {
    expect(appendCorpQueryParams("/x", { query: { "": "a", score: Number.NaN, limit2: Number.POSITIVE_INFINITY, ok: 3 } })).toBe("/x?ok=3");
    expect(appendCorpQueryParams("/x", { query: { city: "nyc" } })).toBe("/x?city=nyc");
  });
});
