import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lighthouse keeper gig reads as labor_moving like a groundskeeper gig", () => {
  expect(parseGigPosting("post a gig: need a lighthouse keeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lighthouse keepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two lighthouse keepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a lighthouse-keeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a lighthousekeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lighthousekeepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need lighthouse keeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lighthouse-keeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lighthousekeeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lighthouse_keeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lighthouse keeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lighthouse keepers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lighthouse keepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lighthouse keeping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lighthouse keeping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not lighthouse-keeping").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not lighthousekeeping").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not lighthouse_keeping").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a lighthouse keeperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lighthousekeepingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lighthouse in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a keeper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lighthouse keeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a lighthouse-keeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a lighthousekeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lighthouse keepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lighthouse keeper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
