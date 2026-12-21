import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an aerialist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need an aerialist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 aerialists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two aerialists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need aerial silks in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an aerial hoop in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need aerial hoops in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need aerial performances in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need aerial-silks in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an aerial-hoop in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an aerialist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three aerialists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no aerialists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an aerialistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an aerial in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two aerialists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an aerialist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
