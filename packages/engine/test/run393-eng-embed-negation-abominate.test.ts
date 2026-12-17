import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-abominate", () => {
  test("eng-embed-negation-abominate", () => {
    expect(cosine(localEmbed("abominate coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abominate coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abominates coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abominates coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abominated coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abominated coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abominating coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abominating coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
