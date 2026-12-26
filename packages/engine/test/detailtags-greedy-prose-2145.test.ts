import { describe, expect, test } from "vitest";
import { detailProse, detailTags, isHypePitchIntent } from "../src/packs/network/taxonomy.ts";

describe("detailTags with prose after the tag list", () => {
  test("the tags are read and the prose stays prose", () => {
    expect(detailTags("tags: hype_pitch bring your deck")).toEqual(["hype_pitch"]);
    expect(isHypePitchIntent({ details: "tags: hype_pitch bring your deck" })).toBe(true);
    expect(detailTags("meet soon; tags: startups, pitch_feedback and bring notes")).toEqual(["startups", "pitch_feedback"]);
    expect(detailProse("tags: hype_pitch bring your deck")).toContain("bring your deck");
  });

  test("a bare tag list at the end still reads whole", () => {
    expect(detailTags("format: one_to_one; tags: startups,pitch_feedback,fundraising"))
      .toEqual(["startups", "pitch_feedback", "fundraising"]);
    expect(detailTags("no tags here")).toEqual([]);
    expect(detailTags(undefined)).toEqual([]);
  });
});
