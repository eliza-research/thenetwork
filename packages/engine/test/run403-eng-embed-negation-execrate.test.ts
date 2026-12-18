import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("eng-embed-negation-execrate", () => {
  test("eng-embed-negation-execrate", () => {
    expect(cosine(localEmbed("execrate coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("execrate coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("execrates coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("execrates coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("execrated coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("execrated coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("execrating coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("execrating coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
