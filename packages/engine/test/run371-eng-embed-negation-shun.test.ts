import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-shun", () => {
  test("eng-embed-negation-shun", () => {
    expect(cosine(localEmbed("shun coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("shun coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
