import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-almost-nearly", () => {
  test("eng-tokenize-stop-almost-nearly", () => {
    expect(tokenize("almost coffee")).toEqual(["coffee"]);
    expect(tokenize("nearly coffee")).toEqual(["coffee"]);
    expect(tokenize("mostly coffee")).toEqual(["coffee"]);
    expect(tokenize("almost nearly coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
