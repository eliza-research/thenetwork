import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-fear", () => {
  test("eng-embed-negation-fear", () => {
    expect(cosine(localEmbed("fear coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("fear coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("fears coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("fears coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("feared coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("feared coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("fearing coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("fearing coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
