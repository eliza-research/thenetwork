import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stallholder gig starts intake like a server gig", () => {
  expect(isGigCommand("need a stallholder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 stallholders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stallholders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a stallholder in Brooklyn?")).toBe(false);
});

test("counted stallholder roles read as slots with the event_staff category", () => {
  expect(parseGigPosting("post a gig: need 2 stallholders in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("post a gig: need two stallholders in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need a stallholder in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff" });
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("refused or audience stallholders do not supply the category", () => {
  expect(parseGigPosting("post a gig: no stallholders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for stallholders").category).toBe("tutoring");
});

test("a stallholder offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a stallholder offering market goods in Brooklyn")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
  expect(classify("I'm a stallholder offering market goods in Brooklyn").desireId).toBe("offer_local_service");
});
