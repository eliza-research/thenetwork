import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mariner gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a mariner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mariners in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a merchant mariner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a merchant-mariner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 merchant mariners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two mariners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need seafaring in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sea-faring in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sea faring in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mariner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mariners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mariners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no seafaring needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sea-faring needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not seafaring")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not sea-faring").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a marinerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need seafaringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a marine in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a merchant in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mariner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a merchant mariner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mariners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mariner?")).toBe(false);
});

test("hiring, bare-plural and postposed-refusal mariner forms", () => {
  expect(isGigCommand("hiring a mariner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a merchant mariner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring mariners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need mariners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: mariners are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: seafaring is not needed").category).toBeUndefined();
});

test("we-need bare-plural, counted hiring and sea-faring refusal mariner forms", () => {
  expect(isGigCommand("we need mariners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 mariners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: sea-faring is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sea faring is not needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
