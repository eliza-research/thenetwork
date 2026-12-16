import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-reject", () => {
  test("eng-embed-negation-reject", () => {
    expect(cosine(localEmbed("reject coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("reject coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
