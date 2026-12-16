import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-renounce", () => {
  test("eng-embed-negation-renounce", () => {
    expect(cosine(localEmbed("renounce coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("renounce coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
