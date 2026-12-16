import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a pedicurist gig reads as creative like a stylist gig", () => {
  expect(parseGigPosting("post a gig: need a pedicurist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pedicurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two pedicurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("pedicurist starts a gig command and a natural offering", () => {
  expect(isGigCommand("need a pedicurist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pedicurists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pedicurist?")).toBe(false);
  expect(parseNaturalGigIntent("I'm a pedicurist offering appointments in Brooklyn")).toMatchObject({ side: "offering", category: "creative" });
});

test("a refused pedicurist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pedicurist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no pedicurists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pedicuristx in Brooklyn, $50/hr").category).toBeUndefined();
});
