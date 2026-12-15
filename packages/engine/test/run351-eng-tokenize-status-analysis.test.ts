import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-status-analysis", () => {
  test("eng-tokenize-status-analysis", () => {
    expect(tokenize("status analysis")).toEqual(["status", "analysis"]);
    expect(tokenize("coffee shops")).toEqual(["coffee", "shop"]);
  });
});
