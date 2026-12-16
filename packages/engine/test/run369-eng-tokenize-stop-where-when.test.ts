import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-where-when", () => {
  test("eng-tokenize-stop-where-when", () => {
    expect(tokenize("where when coffee")).toEqual(["coffee"]);
    expect(tokenize("who coffee")).toEqual(["coffee"]);
  });
});
