import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-whether-whichever", () => {
  test("eng-tokenize-stop-whether-whichever", () => {
    expect(tokenize("whether coffee")).toEqual(["coffee"]);
    expect(tokenize("whichever coffee")).toEqual(["coffee"]);
    expect(tokenize("whenever coffee")).toEqual(["coffee"]);
    expect(tokenize("wherever coffee")).toEqual(["coffee"]);
    expect(tokenize("whether whichever coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
