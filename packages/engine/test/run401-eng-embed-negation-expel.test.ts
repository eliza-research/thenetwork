import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-expel", () => {
  test("eng-embed-negation-expel", () => {
    expect(cosine(localEmbed("expel coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("expel coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("expels coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("expels coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("expelled coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("expelled coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("expelling coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("expelling coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
