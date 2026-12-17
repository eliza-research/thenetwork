import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a panflutist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a panflutist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a pan flute player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a pan-flutist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted panflutists supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 panflutists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two panflutists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 pan flute players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a panflutist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a panflutist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 panflutists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pan flute player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a panflutist?")).toBe(false);
});

test("a refused panflutist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a panflutist, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two panflutists, need three tutors, $50/hr")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no panflutists needed, $50/hr").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a pan flute in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a panflutistx in Brooklyn, $50/hr").category).toBeUndefined();
});
