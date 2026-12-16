import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-boycott", () => {
  test("eng-embed-negation-boycott", () => {
    expect(cosine(localEmbed("boycott coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("boycott coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("boycotted coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("boycotted coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
