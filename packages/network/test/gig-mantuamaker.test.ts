import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a mantuamaker gig starts intake like a stylist gig", () => {
  expect(isGigCommand("need a mantuamaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mantuamakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mantuamakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a mantuamaker in Brooklyn?")).toBe(false);
});

test("counted mantuamaker roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 mantuamakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two mantuamakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a mantuamaker in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("refused or audience mantuamakers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no mantuamakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for mantuamakers").category).toBe("event_staff");
});

test("a mantuamaker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a mantuamaker offering gown making in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a mantuamaker offering gown making in Brooklyn").desireId).toBe("offer_local_service");
});
