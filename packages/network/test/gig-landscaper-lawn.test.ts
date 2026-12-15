import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a landscaper or lawn-care request reaches gig intake like a handyman request", () => {
  expect(isGigCommand("need a landscaper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need lawn care in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a handyman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a landscaper?")).toBe(false);
  expect(isGigCommand("need a landscape in Brooklyn")).toBe(false);
});

test("a stated count of landscapers reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 landscapers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 landscapers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two landscapers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("landscaper and lawn-care postings carry their skills", () => {
  expect(parseGigPosting("need 2 landscapers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, skills: ["landscaping"],
  });
  expect(parseGigPosting("need lawn care in Brooklyn, $50/hr").skills).toEqual(["lawn_care"]);
  expect(parseGigPosting("need a handyman in Brooklyn, no lawn care needed").skills).toBeUndefined();
});

test("a landscaper offering lawn care reads as a natural gig offer", () => {
  const offer = parseNaturalGigIntent("I'm a landscaper offering lawn care in Brooklyn");
  expect(offer?.side).toBe("offering");
  expect(offer?.skills).toEqual(["landscaping", "lawn_care"]);
  expect(parseNaturalGigIntent("offering lawn care in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("offering lawn ornaments")).toBeUndefined();
});
