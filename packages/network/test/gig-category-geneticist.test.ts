import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a geneticist gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a geneticist in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 geneticists in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two geneticists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a geneticist offering is recognised, and need-a-geneticist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a geneticist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm a geneticist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a geneticist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 geneticists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become geneticist gigs", () => {
  expect(parseGigPosting("post a gig: need a geneticist, not 2 geneticists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a geneticist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two geneticists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a geneticistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 geneticistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
