import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a manicurist gig reads as creative like a stylist gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a manicurist in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 manicurists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a manicurist offering is recognised, and need-a-manicurist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a manicurist offering manicures");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a manicurist offering manicures").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a manicurist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 manicurists $50/hr")).toBe(true);
});

test("questions and lookalikes do not become manicurist gigs", () => {
  expect(isGigCommand("Do you need two manicurists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a manicuristx in Brooklyn, $50/hr").category).toBeUndefined();
});
