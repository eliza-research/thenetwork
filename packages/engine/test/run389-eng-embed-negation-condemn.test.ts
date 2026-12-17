import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-condemn", () => {
  test("eng-embed-negation-condemn", () => {
    expect(cosine(localEmbed("condemn coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("condemn coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("condemns coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("condemns coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("condemned coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("condemned coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("condemning coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("condemning coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
    expect(cosine(localEmbed("condemned building"), localEmbed("no building"))).toBeGreaterThan(cosine(localEmbed("condemned building"), localEmbed("building"))); expect(cosine(localEmbed("condemned meat"), localEmbed("no meat"))).toBeGreaterThan(cosine(localEmbed("condemned meat"), localEmbed("meat")));
  });
});
