import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lyricist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a lyricist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lyricists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a lyricist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a lyricistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled lyricist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 lyricists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two lyricists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 lyricist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused lyricist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two lyricists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no lyricists needed").category).toBeUndefined();
});

test("a lyricist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a lyricist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lyricists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lyricist?")).toBe(false);
  expect(isGigCommand("We don't need a lyricist in Brooklyn, $50/hr")).toBe(false);
});
