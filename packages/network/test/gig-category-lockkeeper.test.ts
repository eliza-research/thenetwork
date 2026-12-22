import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lockkeeper gig reads as labor_moving like a locksmith gig", () => {
  expect(parseGigPosting("post a gig: need a lockkeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lockkeepers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a lock keeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a lock-keeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lockkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two lock keepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need lockkeeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lock keeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lock-keeping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lockkeeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lockkeepers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lockkeepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lockkeeping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lock keeping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lockkeeping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not lock-keeping").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a lockkeeperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lockkeepingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lock in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a keeper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lockkeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a lock keeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lockkeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lockkeeper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
