import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a washintist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a washintist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 washintists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two washintists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted washintists start a gig, refused washintists do not supply category or count", () => {
  expect(isGigCommand("need 2 washintists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a washintist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no washintists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two washintists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two washintists?")).toBe(false);
});

test("a washintist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three washintists").slots).toBeUndefined();
  expect(parseGigPosting("need a washintist to serve 12 people").slots).toBeUndefined();
});
