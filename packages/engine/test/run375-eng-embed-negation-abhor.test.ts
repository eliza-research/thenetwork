import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-abhor", () => {
  test("eng-embed-negation-abhor", () => {
    expect(cosine(localEmbed("abhor coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abhor coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("abhorred coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abhorred coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
