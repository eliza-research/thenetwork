import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-scorn", () => {
  test("eng-embed-negation-scorn", () => {
    expect(cosine(localEmbed("scorn coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("scorn coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("scorned coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("scorned coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
