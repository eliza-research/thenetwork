import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a demographer gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a demographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 demographers in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two demographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a demographer offering is recognised, and need-a-demographer starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a demographer offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm a demographer offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a demographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 demographers $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become demographer gigs", () => {
  expect(parseGigPosting("post a gig: need a demographer, not 2 demographers, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a demographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two demographers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a demographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 demographersx in Brooklyn, $50/hr").slots).toBeUndefined();
});
