import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-ostracize", () => {
  test("eng-embed-negation-ostracize", () => {
    expect(cosine(localEmbed("ostracize coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("ostracize coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("ostracizes coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("ostracizes coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("ostracized coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("ostracized coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("ostracizing coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("ostracizing coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
