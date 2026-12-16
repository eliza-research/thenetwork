import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-refrain", () => {
  test("eng-embed-negation-refrain", () => {
    expect(cosine(localEmbed("refrain from coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("refrain from coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
