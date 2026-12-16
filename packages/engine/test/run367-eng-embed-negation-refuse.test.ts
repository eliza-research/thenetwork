import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-refuse", () => {
  test("eng-embed-negation-refuse", () => {
    expect(cosine(localEmbed("refuse coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("refuse coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
