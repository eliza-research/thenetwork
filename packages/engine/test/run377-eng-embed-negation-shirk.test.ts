import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-shirk", () => {
  test("eng-embed-negation-shirk", () => {
    expect(cosine(localEmbed("shirk coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("shirk coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("shirks coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("shirks coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("shirked coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("shirked coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("shirking coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("shirking coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
