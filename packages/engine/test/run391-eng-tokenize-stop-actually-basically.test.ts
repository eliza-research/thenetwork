import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-actually-basically", () => {
  test("eng-tokenize-stop-actually-basically", () => {
    expect(tokenize("actually coffee")).toEqual(["coffee"]);
    expect(tokenize("basically coffee")).toEqual(["coffee"]);
    expect(tokenize("literally coffee")).toEqual(["coffee"]);
    expect(tokenize("actually basically coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
