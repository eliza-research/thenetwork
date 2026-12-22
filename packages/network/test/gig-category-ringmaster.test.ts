import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ringmaster gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a ringmaster in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ringmasters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ring master in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ring-master in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ring masters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ring masters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need ringmastering in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ring mastering in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ring-mastering in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ring master")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ringmasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ringmasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ringmastering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ring mastering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ring mastering")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ring-mastering").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a ringmasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ring masteringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ring in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a master in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ring master in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ringmaster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ringmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("We need a RING  MASTER in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ringsmaster in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Need a ringmaster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
