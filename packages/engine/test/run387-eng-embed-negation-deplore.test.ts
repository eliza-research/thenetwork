import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-deplore", () => {
  test("eng-embed-negation-deplore", () => {
    expect(cosine(localEmbed("deplore coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("deplore coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("deplores coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("deplores coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("deplored coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("deplored coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("deploring coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("deploring coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
