import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a physicist gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a physicist in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 physicists in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two physicists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a physicist offering is recognised, and need-a-physicist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a physicist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm a physicist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a physicist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 physicists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become physicist gigs", () => {
  expect(parseGigPosting("post a gig: need a physicist, not 2 physicists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a physicist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two physicists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a physicistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 physicistsx in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a physician in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need physics help in Brooklyn, $50/hr").category).toBeUndefined();
});
