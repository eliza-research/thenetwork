import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-spurn", () => {
  test("eng-embed-negation-spurn", () => {
    expect(cosine(localEmbed("spurn coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("spurn coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
