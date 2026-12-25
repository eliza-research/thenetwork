import { describe, expect, test } from "vitest";
import { cosine, localEmbed } from "../src/embed.ts";

describe("embed negation with yet", () => {
  test("yet right after a negation cue does not cancel the negation", () => {
    expect(localEmbed("not yet interested in dating")).toEqual(localEmbed("not interested in dating"));
    expect(localEmbed("never yet tried dating")).toEqual(localEmbed("never tried dating"));
    expect(localEmbed("not yet interested in dating")).not.toEqual(localEmbed("interested in dating"));
    expect(cosine(localEmbed("not yet interested in dating"), localEmbed("dating")))
      .toBeLessThan(cosine(localEmbed("interested in dating"), localEmbed("dating")));
  });

  test("yet still breaks a clause once no negation is active", () => {
    expect(localEmbed("not interested in dating yet keen on hiking"))
      .toEqual(localEmbed("not interested in dating, keen on hiking"));
    expect(localEmbed("interested in dating yet not in bars"))
      .toEqual(localEmbed("interested in dating, not in bars"));
  });
});
