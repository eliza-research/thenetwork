import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a botanist gig reads as creative like a floral gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a botanist in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 botanists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two botanists in Brooklyn, $50/hr").slots).toBe(2);
});

test("a botanist offering is recognised, and need-a-botanist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a botanist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a botanist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a botanist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 botanists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become botanist gigs", () => {
  expect(parseGigPosting("post a gig: need a botanist, not 2 botanists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a botanist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two botanists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a botanistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 botanistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
