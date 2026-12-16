import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a conservator gig reads as creative like an illustrator gig, with counted slots", () => {
  expect(parseGigPosting("post a gig: need a conservator in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 conservators in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two conservators in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("a conservator offering is recognised, and need-a-conservator starts a gig", () => {
  const intent = parseNaturalGigIntent("I'm a conservator offering art restoration");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("creative");
  expect(classify("I'm a conservator offering art restoration").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a conservator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 conservators $50/hr")).toBe(true);
});

test("refused counts, questions and lookalikes do not become conservator gigs", () => {
  expect(parseGigPosting("post a gig: need a conservator, not 2 conservators, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a conservator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two conservators?")).toBe(false);
  expect(parseGigPosting("post a gig: need a conservatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 conservatorsx in Brooklyn, $50/hr").slots).toBeUndefined();
});
