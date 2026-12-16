import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-loathe", () => {
  test("eng-embed-negation-loathe", () => {
    expect(cosine(localEmbed("loathe coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("loathe coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
