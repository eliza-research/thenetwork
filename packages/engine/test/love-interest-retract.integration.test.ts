import { describe, expect, it } from "vitest";
import { extractLoveProfile, loveOnboardTags } from "../src/packs/love/extract.ts";

describe("love interest and activity retraction", () => {
  it("drops an interest the member takes back in a later message", () => {
    const p = extractLoveProfile([
      "I'm into climbing and jazz",
      "actually I'm not into climbing anymore",
    ]);
    expect(p.interests.map(i => i.value)).toEqual(["jazz"]);
    expect(loveOnboardTags(p).tags.map(t => t.tag)).not.toContain("climbing");
  });

  it("lets the later statement win inside one message, both ways", () => {
    const retracted = extractLoveProfile(["I'm into climbing, actually not into climbing, I'm into jazz"]);
    expect(retracted.interests.map(i => i.value)).toEqual(["jazz"]);
    const restored = extractLoveProfile([
      "I'm into climbing",
      "I'm not into climbing, actually I do love climbing",
    ]);
    expect(restored.interests.map(i => i.value)).toEqual(["climbing"]);
  });

  it("drops a first-date activity the member refuses and clears its tag", () => {
    const p = extractLoveProfile([
      { text: "dinner", asked: "activities" },
      { text: "actually no dinner, coffee instead", asked: "activities" },
    ]);
    expect(p.activities.map(a => a.value)).toEqual(["coffee"]);
    const { tags, replaces } = loveOnboardTags(p);
    expect(tags.map(t => t.tag)).toContain("love:activity:coffee");
    expect(tags.map(t => t.tag)).not.toContain("love:activity:dinner");
    expect(replaces).toContain("love:activity:");
  });

  it("keeps a plain negated mention from creating an interest", () => {
    const p = extractLoveProfile(["I'm not into climbing, I'm into jazz"]);
    expect(p.interests.map(i => i.value)).toEqual(["jazz"]);
  });
});
