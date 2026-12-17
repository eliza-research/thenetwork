import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-banish", () => {
  test("eng-embed-negation-banish", () => {
    expect(cosine(localEmbed("banish coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("banish coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("banishes coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("banishes coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("banished coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("banished coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("banishing coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("banishing coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
