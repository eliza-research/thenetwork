import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-irregular-plural", () => {
  test("eng-tokenize-irregular-plural", () => {
    expect(tokenize("children")).toEqual(["child"]);
    expect(tokenize("women")).toEqual(["woman"]);
    expect(tokenize("coffee shops")).toEqual(["coffee", "shop"]);
  });
});
