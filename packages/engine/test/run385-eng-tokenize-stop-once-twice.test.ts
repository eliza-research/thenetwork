import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-once-twice", () => {
  test("eng-tokenize-stop-once-twice", () => {
    expect(tokenize("once coffee")).toEqual(["coffee"]);
    expect(tokenize("twice coffee")).toEqual(["coffee"]);
    expect(tokenize("again coffee")).toEqual(["coffee"]);
    expect(tokenize("once twice coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
