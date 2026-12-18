import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a khluiist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a khluiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need khluiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted khluiists read as slots like other counted roles", () => {
  expect(parseGigPosting("post a gig: need 2 khluiists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two khluiists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 khluiists in Brooklyn, $50/hr")).toBe(true);
});

test("a singular khluiist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a khluiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance khluiist, remote, $50/hr")).toBe(true);
  expect(parseGigPosting("need a khluiist in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", title: "khluiist", rateUnit: "hourly", rateMinCents: 5000 });
});

test("a refused khluiist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a khluiist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two khluiists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no khluiists needed").category).toBeUndefined();
});

test("a bare khlui, a lookalike, or a question is not a khluiist gig", () => {
  expect(parseGigPosting("post a gig: need a khlui in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a khluiistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a khluiist?")).toBe(false);
  expect(isGigCommand("need a khluiist?")).toBe(false);
});
