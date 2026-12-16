import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-upon-during", () => {
  test("eng-tokenize-stop-upon-during", () => {
    expect(tokenize("upon coffee")).toEqual(["coffee"]);
    expect(tokenize("during coffee")).toEqual(["coffee"]);
    expect(tokenize("although coffee")).toEqual(["coffee"]);
    expect(tokenize("upon during coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
