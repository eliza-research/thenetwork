import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-his-hers", () => {
  test("eng-tokenize-stop-his-hers", () => {
    expect(tokenize("his hers coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
