import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stoneworker gig reads as labor_moving like a mason gig", () => {
  expect(parseGigPosting("post a gig: need a stoneworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stoneworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stone worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stone-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 stoneworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two stone workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need stoneworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stone working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stone-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mason in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stoneworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stoneworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stoneworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stoneworking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stone working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stoneworking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not stone-working").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stoneworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stoneworkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stone in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stoneworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stone worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stoneworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stoneworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stoneworking tutor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stoneworker instructor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stone-worker trainer").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
