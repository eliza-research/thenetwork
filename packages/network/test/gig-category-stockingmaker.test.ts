import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stockingmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a stockingmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stockingmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stocking maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stocking-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 stocking makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two stocking makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need stockingmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stocking making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stocking-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stocking maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stocking makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stocking makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stockingmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stocking making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stocking making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not stocking-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stockingmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stocking makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stocking in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stocking maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stockingmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stocking makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need stockingmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for stocking makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring stockingmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stocking maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
