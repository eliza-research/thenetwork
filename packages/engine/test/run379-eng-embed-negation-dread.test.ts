import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-dread", () => {
  test("eng-embed-negation-dread", () => {
    expect(cosine(localEmbed("dread coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dread coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("dreads coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dreads coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("dreaded coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dreaded coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("dreading coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("dreading coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
