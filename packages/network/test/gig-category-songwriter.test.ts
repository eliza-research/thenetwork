import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a songwriter gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a songwriter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 songwriters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a songwriter lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a songwriterx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled songwriter requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 songwriters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two songwriters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 songwriter, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused songwriter request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two songwriters, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no songwriters needed").category).toBeUndefined();
});

test("a songwriter request starts a gig, a question does not", () => {
  expect(isGigCommand("need a songwriter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 songwriters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a songwriter?")).toBe(false);
  expect(isGigCommand("We don't need a songwriter in Brooklyn, $50/hr")).toBe(false);
});
