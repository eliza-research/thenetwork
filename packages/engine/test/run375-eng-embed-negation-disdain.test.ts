import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-disdain", () => {
  test("eng-embed-negation-disdain", () => {
    expect(cosine(localEmbed("disdain coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disdain coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disdained coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disdained coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
