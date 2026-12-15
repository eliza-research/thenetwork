import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-hardly", () => {
  test("eng-embed-negation-hardly", () => {
    expect(cosine(localEmbed("hardly coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("hardly coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
