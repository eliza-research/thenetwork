import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-abstain", () => {
  test("eng-embed-negation-abstain", () => {
    expect(cosine(localEmbed("abstain from coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abstain from coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
    expect(cosine(localEmbed("abstained from coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("abstained from coffee"), localEmbed("coffee")));
  });
});
