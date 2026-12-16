import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-oppose", () => {
  test("eng-embed-negation-oppose", () => {
    expect(cosine(localEmbed("opposed to coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("opposed to coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
