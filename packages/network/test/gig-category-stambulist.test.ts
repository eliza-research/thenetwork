import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stambulist gig reads as creative like a magician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a stambulist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stambul in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted stambulists read as slots like counted magicians", () => {
  expect(isGigCommand("need two stambulists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two stambulists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("need 2 stambulists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("not two stambulists, need three tutors")).toMatchObject({
    slots: 3, category: "tutoring",
  });
});

test("a stambulist audience or near-miss does not set category or slots", () => {
  expect(parseGigPosting("need a tutor to help three stambulists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stambulistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need two stambulists?")).toBe(false);
});
