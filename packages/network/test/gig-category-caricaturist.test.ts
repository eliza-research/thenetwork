import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a caricaturist gig reads as creative like other craft/performer gigs", () => {
  expect(parseGigPosting("post a gig: need a caricaturist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 caricaturists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two caricaturists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted caricaturists start a gig, refused caricaturists do not supply category or count", () => {
  expect(isGigCommand("need 2 caricaturists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a caricaturist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no caricaturists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two caricaturists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two caricaturists?")).toBe(false);
});

test("a caricaturist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three caricaturists").slots).toBeUndefined();
  expect(parseGigPosting("need a caricaturist to serve 12 people").slots).toBeUndefined();
});
