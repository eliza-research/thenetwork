import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a staymaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a staymaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need staymakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stay maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stay-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 staymakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two stay makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need staymaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stay making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stay-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a staymaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three staymakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no staymakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no staymaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stay making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not staymaking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not stay-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a staymakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need staymakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stay in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stays in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a staymaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stay maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two staymakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a staymaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
