import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-sometimes-perhaps", () => {
  test("eng-tokenize-stop-sometimes-perhaps", () => {
    expect(tokenize("sometimes coffee")).toEqual(["coffee"]);
    expect(tokenize("perhaps coffee")).toEqual(["coffee"]);
    expect(tokenize("quite coffee")).toEqual(["coffee"]);
    expect(tokenize("sometimes perhaps coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
