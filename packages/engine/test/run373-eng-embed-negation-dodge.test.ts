import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-dodge", () => {
  test("eng-embed-negation-dodge", () => {
    expect(cosine(localEmbed("dodge coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dodge coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
    expect(cosine(localEmbed("dodged coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dodged coffee"), localEmbed("coffee")));
  });
});
