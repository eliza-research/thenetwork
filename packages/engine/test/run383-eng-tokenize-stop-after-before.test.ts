import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-after-before", () => {
  test("eng-tokenize-stop-after-before", () => {
    expect(tokenize("after coffee")).toEqual(["coffee"]);
    expect(tokenize("before coffee")).toEqual(["coffee"]);
    expect(tokenize("between coffee")).toEqual(["coffee"]);
    expect(tokenize("after before coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
