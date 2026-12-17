import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-eschew", () => {
  test("eng-embed-negation-eschew", () => {
    expect(cosine(localEmbed("eschew coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("eschew coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("eschews coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("eschews coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("eschewed coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("eschewed coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("eschewing coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("eschewing coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
