import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a novelist gig reads as writing_ops like a writer gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a novelist in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 novelists in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two novelists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a novelist offering is recognised, and need-a-novelist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a novelist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm a novelist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a novelist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 novelists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become novelist gigs", () => {
  expect(parseGigPosting("post a gig: need a novelist, not 2 novelists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a novelist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two novelists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a novelistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 novelistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
