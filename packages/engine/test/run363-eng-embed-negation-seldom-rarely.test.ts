import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-seldom-rarely", () => {
  test("eng-embed-negation-seldom-rarely", () => {
    expect(cosine(localEmbed("seldom coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("seldom coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
