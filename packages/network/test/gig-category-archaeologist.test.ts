import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("an archaeologist gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need an archaeologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an archeologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 archaeologists in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two archaeologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("an archaeologist offering is recognised, and need-an-archaeologist starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm an archaeologist offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm an archaeologist offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need an archaeologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 archaeologists $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become archaeologist gigs", () => {
  expect(parseGigPosting("post a gig: need an archaeologist, not 2 archaeologists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not an archaeologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two archaeologists?")).toBe(false);
  expect(parseGigPosting("post a gig: need an archaeologistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 archaeologistsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
