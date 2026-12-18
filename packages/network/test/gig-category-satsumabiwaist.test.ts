import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a satsumabiwaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a satsumabiwaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 satsumabiwaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two satsumabiwaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a satsumabiwaist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a satsumabiwaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two satsumabiwaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a satsumabiwaist?")).toBe(false);
  expect(isGigCommand("We don't need a satsumabiwaist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused satsumabiwaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a satsumabiwaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two satsumabiwaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no satsumabiwaists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a satsuma biwa in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a satsumabiwaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
