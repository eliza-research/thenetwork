import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-resist", () => {
  test("eng-embed-negation-resist", () => {
    expect(cosine(localEmbed("resist coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("resist coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("resists coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("resists coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("resisted coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("resisted coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("resisting coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("resisting coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
