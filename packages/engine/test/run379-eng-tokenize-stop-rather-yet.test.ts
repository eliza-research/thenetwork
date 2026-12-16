import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-rather-yet", () => {
  test("eng-tokenize-stop-rather-yet", () => {
    expect(tokenize("rather coffee")).toEqual(["coffee"]);
    expect(tokenize("yet coffee")).toEqual(["coffee"]);
    expect(tokenize("towards coffee")).toEqual(["coffee"]);
    expect(tokenize("rather yet coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
