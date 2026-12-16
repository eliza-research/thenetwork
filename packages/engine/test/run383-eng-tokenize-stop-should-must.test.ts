import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-should-must", () => {
  test("eng-tokenize-stop-should-must", () => {
    expect(tokenize("should coffee")).toEqual(["coffee"]);
    expect(tokenize("must coffee")).toEqual(["coffee"]);
    expect(tokenize("shall coffee")).toEqual(["coffee"]);
    expect(tokenize("should must coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
