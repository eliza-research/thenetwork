import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sonographer gig reads as tutoring like a trainer gig", () => {
  expect(parseGigPosting("post a gig: need a sonographer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 sonographers in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a trainer in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 sonographers, $50/hr, Brooklyn")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need two sonographers in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 florists, not a sonographer")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist for sonographers").category).toBe("creative");
  expect(parseGigPosting("post a gig: no sonographers needed").category).toBeUndefined();
  expect(isGigCommand("Do you need two sonographers?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need sonography in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sonographerx in Brooklyn, $50/hr").category).toBeUndefined();
});
