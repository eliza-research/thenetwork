import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a morin khuurist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a morin khuurist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 morin khuurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two morin khuurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a morin khuurist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a morin khuurist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two morin khuurists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a morin khuurist?")).toBe(false);
  expect(isGigCommand("We don't need a morin khuurist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused morin khuurist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a morin khuurist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two morin khuurists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no morin khuurists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a morin khuur in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a morin khuuristx in Brooklyn, $50/hr").category).toBeUndefined();
});
