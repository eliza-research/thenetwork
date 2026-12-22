import { describe, expect, it } from "vitest";
import { extractLoveProfile, loveOnboardTags } from "../src/packs/love/extract.ts";

describe("love values stated twice in one sentence", () => {
  it("reads the later statement as the correction", () => {
    expect(extractLoveProfile(["I smoke, actually I don't smoke"]).values.smoking?.value).toBe("never");
    expect(extractLoveProfile(["I don't smoke, actually I smoke"]).values.smoking?.value).toBe("regular");
    expect(extractLoveProfile(["I want kids, actually I don't want kids"]).values.wantsKids?.value).toBe("no");
    expect(extractLoveProfile(["I drink a lot, actually I don't drink"]).values.drinking?.value).toBe("never");
  });

  it("keeps single statements and cross-sentence corrections as they were", () => {
    expect(extractLoveProfile(["I smoke socially"]).values.smoking?.value).toBe("sometimes");
    expect(extractLoveProfile(["I smoke. Actually I don't smoke."]).values.smoking?.value).toBe("never");
    const tags = loveOnboardTags(extractLoveProfile(["I smoke, actually I don't smoke"])).tags.map(t => t.tag);
    expect(tags).toContain("love:smoking:never");
    expect(tags).not.toContain("love:smoking:regular");
  });
});

describe("don't smoke with a non-cigarette object", () => {
  it("does not read as never smoking", () => {
    expect(extractLoveProfile(["I smoke, actually I don't smoke weed"]).values.smoking?.value).toBe("regular");
    expect(extractLoveProfile(["I smoke, actually I don't smoke"]).values.smoking?.value).toBe("never");
  });
});

describe("nested negated statements are not corrections", () => {
  it("not very religious stays 1, and don't drink coffee keeps social drinking", () => {
    expect(extractLoveProfile(["I'm not very religious"]).values.religionImportance?.value).toBe(1);
    expect(extractLoveProfile(["I drink socially, but I don't drink coffee"]).values.drinking?.value).toBe("social");
    expect(extractLoveProfile(["I drink socially, actually I don't drink"]).values.drinking?.value).toBe("never");
    expect(extractLoveProfile(["I drink socially, actually I don't drink alcohol"]).values.drinking?.value).toBe("never");
  });
});
