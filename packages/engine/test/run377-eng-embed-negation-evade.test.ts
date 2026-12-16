import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-evade", () => {
  test("eng-embed-negation-evade", () => {
    expect(cosine(localEmbed("evade coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("evade coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("evades coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("evades coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("evaded coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("evaded coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("evading coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("evading coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
