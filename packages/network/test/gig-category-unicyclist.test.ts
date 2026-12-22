import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a unicyclist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a unicyclist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need unicyclists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a uni-cyclist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 unicyclists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two unicyclists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need unicycling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need uni-cycling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a unicyclist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three unicyclists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no unicyclists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no unicycling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not unicycling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not uni-cycling").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a unicyclistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need unicyclingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a unicycle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cyclist in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a unicyclist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a uni-cyclist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two unicyclists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a unicyclist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
