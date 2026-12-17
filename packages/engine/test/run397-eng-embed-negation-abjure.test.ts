import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-abjure", () => {
  test("eng-embed-negation-abjure", () => {
    expect(cosine(localEmbed("abjure coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abjure coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abjures coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abjures coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abjured coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abjured coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abjuring coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abjuring coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
