import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-disavow", () => {
  test("eng-embed-negation-disavow", () => {
    expect(cosine(localEmbed("disavow coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disavow coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disavows coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disavows coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disavowed coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disavowed coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disavowing coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disavowing coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
