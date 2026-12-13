import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("localEmbed negated lists", () => {
  test("every item of a negated list stays negated", () => {
    expect(cosine(localEmbed("no bars, clubs, or pubs"), localEmbed("bars clubs pubs"))).toBeLessThan(0);
    expect(cosine(localEmbed("no bars or clubs or pubs"), localEmbed("bars clubs pubs"))).toBeLessThan(0);
    expect(cosine(localEmbed("no smoking, drinking, or vaping"), localEmbed("smoking drinking vaping"))).toBeLessThan(0);
    expect(cosine(localEmbed("bars, clubs, or pubs"), localEmbed("bars clubs pubs"))).toBeGreaterThan(0.9);
  });

  test("a new clause after the comma stays positive", () => {
    expect(cosine(localEmbed("no bars, I love clubs"), localEmbed("clubs"))).toBeGreaterThan(0.4);
    expect(cosine(localEmbed("no bars. Clubs are great"), localEmbed("clubs"))).toBeGreaterThan(0.4);
    expect(cosine(localEmbed("not tonight, tomorrow works"), localEmbed("tomorrow"))).toBeGreaterThan(0);
  });
});
