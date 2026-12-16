import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-own-same", () => {
  test("eng-tokenize-stop-own-same", () => {
    expect(tokenize("own coffee")).toEqual(["coffee"]);
    expect(tokenize("same coffee")).toEqual(["coffee"]);
    expect(tokenize("too coffee")).toEqual(["coffee"]);
    expect(tokenize("own same coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
