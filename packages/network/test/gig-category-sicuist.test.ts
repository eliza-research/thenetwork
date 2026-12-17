import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sicuist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sicuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sicu player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted sicuists supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 sicuists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sicuists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 sicu players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a sicuist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a sicuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sicuists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a sicu player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sicuist?")).toBe(false);
});

test("a refused sicuist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sicuist, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two sicuists, need three tutors, $50/hr")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no sicuists needed, $50/hr").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sicu in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sicuistx in Brooklyn, $50/hr").category).toBeUndefined();
});
