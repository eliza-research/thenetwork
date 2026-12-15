import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a hosier gig reads like a tailor gig", () => {
  expect(isGigCommand("need a hosier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hosiers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hosiers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a hosier in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hosiers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
  });
});

test("a hosier offering services reads as a local-service offer like a tailor", () => {
  expect(parseNaturalGigIntent("I'm a hosier offering custom hosiery")).toMatchObject({ side: "offering" });
  const c = classify("I'm a hosier offering custom hosiery");
  expect(c.kind).toBe("people_request");
  expect(c.desireId).toBe("offer_local_service");
});

test("a hosier lookalike or a question does not read as a hosier gig", () => {
  expect(isGigCommand("need a hosierx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Do you need a hosier?")).toBe(false);
  expect(parseGigPosting("post a gig: need a hosierx in Brooklyn, $50/hr").category).toBeUndefined();
});
