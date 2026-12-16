import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-forgo", () => {
  test("eng-embed-negation-forgo", () => {
    expect(cosine(localEmbed("forgo coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("forgo coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
