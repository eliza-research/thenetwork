import { describe, expect, it } from "vitest";
import { extractLoveProfile, loveOnboardTags } from "../src/packs/love/extract.ts";

describe("love partner-clause attribution", () => {
  it("keeps the member's own interest stated before a partner clause", () => {
    const p = extractLoveProfile(["I'm into climbing, looking for someone who likes jazz"]);
    expect(p.interests.map(i => i.value)).toEqual(["climbing"]);
    expect(loveOnboardTags(p).tags.map(t => t.tag)).toContain("climbing");
    expect(loveOnboardTags(p).tags.map(t => t.tag)).not.toContain("jazz");
  });

  it("keeps the member's own interest stated after a partner clause", () => {
    const p = extractLoveProfile(["Looking for someone who likes jazz, I'm into climbing"]);
    expect(p.interests.map(i => i.value)).toEqual(["climbing"]);
  });

  it("still stores nothing from a partner-only clause", () => {
    const p = extractLoveProfile(["Looking for someone who likes jazz and climbing"]);
    expect(p.interests.map(i => i.value)).toEqual([]);
  });

  it("keeps a first-date activity stated beside a partner clause", () => {
    const p = extractLoveProfile(["For a first date I'd love dinner, looking for someone who likes jazz"]);
    expect(p.activities.map(a => a.value)).toEqual(["dinner"]);
    expect(p.interests.map(i => i.value)).toEqual([]);
  });

  it("does not treat a first-person aside inside the partner clause as a self-reset", () => {
    expect(extractLoveProfile(["Looking for someone who, I hope, likes jazz"]).interests.map(i => i.value)).toEqual([]);
    expect(extractLoveProfile(["Looking for someone who, I'm told, loves jazz"]).interests.map(i => i.value)).toEqual([]);
  });
});
