import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-revile", () => {
  test("eng-embed-negation-revile", () => {
    expect(cosine(localEmbed("revile coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("revile coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("reviles coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("reviles coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("reviled coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("reviled coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("reviling coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("reviling coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
