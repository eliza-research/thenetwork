import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-repudiate", () => {
  test("eng-embed-negation-repudiate", () => {
    expect(cosine(localEmbed("repudiate coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("repudiate coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("repudiates coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("repudiates coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("repudiated coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("repudiated coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("repudiating coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("repudiating coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
