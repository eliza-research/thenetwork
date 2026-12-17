import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-scarcely", () => {
  test("eng-embed-negation-scarcely", () => {
    expect(cosine(localEmbed("scarcely coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("scarcely coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
    expect(cosine(localEmbed("infrequently coffee"), localEmbed("coffee"))).toBeGreaterThan(cosine(localEmbed("infrequently coffee"), localEmbed("no coffee")));
  });
});
