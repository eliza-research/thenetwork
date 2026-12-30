import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";

describe("love onboarding prefix age caps", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads prefix caps like their suffix and floor twins", () => {
    expect(extractLoveProfile([base + "at most 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "maximum 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "no more than 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "not more than 30" + tail]).ageRange?.value).toEqual([18, 30]);
  });

  it("combines a prefix cap with a floor into one range", () => {
    expect(extractLoveProfile([base + "at least 25, at most 30" + tail]).ageRange?.value).toEqual([25, 30]);
  });

  it("keeps the caps it already read, exclusive ones exclusive", () => {
    expect(extractLoveProfile([base + "max 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "30 at most" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("leaves non-age prefix caps unread", () => {
    expect(extractLoveProfile([base + "at most 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "maximum 30 dollars" + tail]).ageRange?.value).toBeUndefined();
  });
});
