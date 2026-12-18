import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a sambucaist gig reads as creative with the sambuca skill, like other musicians", () => {
  expect(parseGigPosting("post a gig: need a sambucaist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["sambuca"],
  });
  expect(parseGigPosting("post a gig: need a sambuca player in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["sambuca"],
  });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("sambucaist counts read as slots and reach gig intake", () => {
  expect(isGigCommand("need a sambucaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a sambuca player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sambucaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 sambucaists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["sambuca"],
  });
  expect(parseGigPosting("post a gig: need two sambuca players in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two sambucaists?")).toBe(false);
});

test("a sambucaist offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a sambucaist available for gigs in Brooklyn")).toMatchObject({
    side: "offering", category: "creative", skills: ["sambuca"],
  });
});

test("the drink and lookalikes do not read as a sambucaist gig", () => {
  expect(isGigCommand("need a sambuca in Brooklyn")).toBe(false);
  expect(parseGigPosting("post a gig: need a sambuca in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sambucaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sambuca playersx in Brooklyn, $50/hr").skills).toBeUndefined();
});
