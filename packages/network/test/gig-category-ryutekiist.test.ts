import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ryutekiist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a ryutekiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ryutekiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ryūtekiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the counted ryutekiist role starts a gig and supplies the count", () => {
  expect(isGigCommand("need two ryutekiists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two ryutekiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 ryutekiists, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 3 });
});

test("a refused or audience ryutekiist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ryutekiist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no ryutekiists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three ryutekiists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two ryutekiists?")).toBe(false);
});

test("the bare instrument or a ryutekiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ryuteki in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ryutekiistx in Brooklyn, $50/hr").category).toBeUndefined();
});
