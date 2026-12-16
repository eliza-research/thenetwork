import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a geographer gig reads as writing_ops like a research assistant gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a geographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  const counted = parseGigPosting("post a gig: need 2 geographers in Brooklyn, $50/hr");
  expect(counted.category).toBe("writing_ops");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two geographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a geographer offering is recognised, and need-a-geographer starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a geographer offering consultations");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("writing_ops");
  expect(classify("I'm a geographer offering consultations").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a geographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 geographers $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become geographer gigs", () => {
  expect(parseGigPosting("post a gig: need a geographer, not 2 geographers, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a geographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two geographers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a geographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 geographersx in Brooklyn, $50/hr").slots).toBeUndefined();
});
