import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("an epidemiologist gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need an epidemiologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 epidemiologists in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two epidemiologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("an epidemiologist offering is recognised, and need-an-epidemiologist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm an epidemiologist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm an epidemiologist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need an epidemiologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 epidemiologists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become epidemiologist gigs", () => {
  expect(parseGigPosting("post a gig: need an epidemiologist, not 2 epidemiologists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not an epidemiologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two epidemiologists?")).toBe(false);
  expect(parseGigPosting("post a gig: need an epidemiologistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 epidemiologistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
