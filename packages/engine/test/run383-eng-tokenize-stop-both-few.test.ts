import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-both-few", () => {
  test("eng-tokenize-stop-both-few", () => {
    expect(tokenize("both coffee")).toEqual(["coffee"]);
    expect(tokenize("few coffee")).toEqual(["coffee"]);
    expect(tokenize("many coffee")).toEqual(["coffee"]);
    expect(tokenize("both few coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
