import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-whom-whose", () => {
  test("eng-tokenize-stop-whom-whose", () => {
    expect(tokenize("whom coffee")).toEqual(["coffee"]);
    expect(tokenize("whose coffee")).toEqual(["coffee"]);
    expect(tokenize("which coffee")).toEqual(["coffee"]);
    expect(tokenize("whom whose coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
