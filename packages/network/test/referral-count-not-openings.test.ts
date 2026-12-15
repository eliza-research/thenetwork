import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("referral and application-cap counts are not opening counts", () => {
  it("does not treat '5 referrals' as openings", () => {
    const draft = parsePosting("Hiring 5 referrals for our team");
    expect(draft.openings).toBeUndefined();
  });
  it("does not treat 'application cap: 10' as openings", () => {
    const draft = parsePosting("We have an application cap: 10 applicants max");
    expect(draft.openings).toBeUndefined();
  });
  it("still reads 'hiring 3 engineers' as openings=3", () => {
    const draft = parsePosting("Hiring 3 engineers for our remote team");
    expect(draft.openings).toBe(3);
  });
  it("still reads '5 openings' as openings=5", () => {
    const draft = parsePosting("5 openings for senior engineers");
    expect(draft.openings).toBe(5);
  });
});
