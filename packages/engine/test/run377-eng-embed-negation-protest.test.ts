import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-protest", () => {
  test("eng-embed-negation-protest", () => {
    expect(cosine(localEmbed("protest coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("protest coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("protests coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("protests coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("protested coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("protested coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("protesting coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("protesting coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
