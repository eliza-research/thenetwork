import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-there-here", () => {
  test("eng-tokenize-stop-there-here", () => {
    expect(tokenize("there here coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
    expect(tokenize("then now coffee")).toEqual(["coffee"]);
    expect(tokenize("there here then now coffee")).toEqual(["coffee"]);
  });
});
