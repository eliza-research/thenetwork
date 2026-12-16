import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-all-any", () => {
  test("eng-tokenize-stop-all-any", () => {
    expect(tokenize("all coffee")).toEqual(["coffee"]);
    expect(tokenize("any coffee")).toEqual(["coffee"]);
    expect(tokenize("each coffee")).toEqual(["coffee"]);
    expect(tokenize("every coffee")).toEqual(["coffee"]);
    expect(tokenize("all any coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
