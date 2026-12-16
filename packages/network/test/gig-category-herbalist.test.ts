import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a herbalist gig reads as creative like a floral gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a herbalist in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 herbalists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two herbalists in Brooklyn, $50/hr").slots).toBe(2);
});

test("a herbalist offering is recognised, and need-a-herbalist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a herbalist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a herbalist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a herbalist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 herbalists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become herbalist gigs", () => {
  expect(parseGigPosting("post a gig: need a herbalist, not 2 herbalists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a herbalist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two herbalists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a herbalistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 herbalistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
