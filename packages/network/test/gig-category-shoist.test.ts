import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shoist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a shoist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "shoist",
  });
  expect(parseGigPosting("post a gig: need a shō player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular shoist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a shoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance shoist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 shoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two shoists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused shoist does not set the category, and sho- lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, not a shoist").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shoemaker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for a show in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a shoist?")).toBe(false);
});
