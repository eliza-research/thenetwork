import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a krappist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a krappist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need krappists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted krappists read as slots like other counted roles", () => {
  expect(parseGigPosting("post a gig: need 2 krappists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two krappists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 krappists in Brooklyn, $50/hr")).toBe(true);
});

test("a singular krappist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a krappist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance krappist, remote, $50/hr")).toBe(true);
  expect(parseGigPosting("need a krappist in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", title: "krappist", rateUnit: "hourly", rateMinCents: 5000 });
});

test("a refused krappist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a krappist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two krappists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no krappists needed").category).toBeUndefined();
});

test("a bare krap, a lookalike, or a question is not a krappist gig", () => {
  expect(parseGigPosting("post a gig: need a krap in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a krappistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a krappist?")).toBe(false);
  expect(isGigCommand("need a krappist?")).toBe(false);
});
