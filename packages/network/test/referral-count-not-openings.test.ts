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
  it("does not treat 'applications capped at 20' as openings (verb form)", () => {
    const draft = parsePosting("Hiring a designer, applications capped at 20 people");
    expect(draft.openings).toBeUndefined();
  });
  it("does not treat 'applications limited to 15' as openings (verb form)", () => {
    const draft = parsePosting("Hiring an engineer, applications limited to 15");
    expect(draft.openings).toBeUndefined();
  });
  it("does not treat 'application cap: 20 people' as openings (colon clause)", () => {
    const draft = parsePosting("We set an application cap: 20 people max, hiring a designer");
    expect(draft.openings).toBeUndefined();
  });
  it("reads 'applications capped at 20 people, 2 openings' as openings=2 (review finding 1)", () => {
    const draft = parsePosting("Hiring a data analyst, applications capped at 20 people, 2 openings");
    expect(draft.openings).toBe(2);
  });
  it("reads 'applications limited to 20 people, 2 openings' as openings=2 (review finding 1)", () => {
    const draft = parsePosting("Hiring a data analyst, applications limited to 20 people, 2 openings");
    expect(draft.openings).toBe(2);
  });
  it("reads 'application cap: 20 people, 2 openings' as openings=2 (review finding 2)", () => {
    const draft = parsePosting("Hiring a data analyst, application cap: 20 people, 2 openings");
    expect(draft.openings).toBe(2);
  });
  it("still reads 'refer 3 people, 2 openings' as openings=2", () => {
    const draft = parsePosting("We refer 3 people, 2 openings");
    expect(draft.openings).toBe(2);
  });
});
