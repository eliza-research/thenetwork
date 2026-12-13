import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("negation filler in the local embedding", () => {
  test("filler after a negation cue does not spend the negation budget", () => {
    expect(cosine(localEmbed("not at all interested in dating"), localEmbed("dating"))).toBeLessThan(0);
    expect(cosine(localEmbed("no longer interested in dating"), localEmbed("dating"))).toBeLessThan(0);
    expect(cosine(localEmbed("not so interested in dating"), localEmbed("dating"))).toBeLessThan(0);
  });

  test("the filled form stays close to the plain negated form", () => {
    expect(cosine(localEmbed("not at all interested in dating"), localEmbed("not interested in dating"))).toBeGreaterThan(0.5);
  });

  test("plain positive and plain negated forms are unchanged", () => {
    expect(cosine(localEmbed("interested in dating"), localEmbed("dating"))).toBeGreaterThan(0.5);
    expect(cosine(localEmbed("not interested in dating"), localEmbed("dating"))).toBeLessThan(0);
  });
});
