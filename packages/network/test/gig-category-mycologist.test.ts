import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a mycologist gig reads as creative like a floral gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a mycologist in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 mycologists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two mycologists in Brooklyn, $50/hr").slots).toBe(2);
});

test("a mycologist offering is recognised, and need-a-mycologist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a mycologist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a mycologist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a mycologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mycologists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become mycologist gigs", () => {
  expect(parseGigPosting("post a gig: need a mycologist, not 2 mycologists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a mycologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two mycologists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a mycologistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 mycologistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
