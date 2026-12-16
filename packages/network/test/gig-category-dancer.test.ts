import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a dancer gig reads as creative like a musician gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a dancer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 dancers in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two dancers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a dancer offering is recognised, and need-a-dancer starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a dancer offering performances");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a dancer offering performances").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a dancer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 dancers $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become dancer gigs", () => {
  expect(parseGigPosting("post a gig: need a dancer, not 2 dancers, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a dancer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two dancers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a dancerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 dancersx in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need dance help in Brooklyn, $50/hr").category).toBeUndefined();
});
