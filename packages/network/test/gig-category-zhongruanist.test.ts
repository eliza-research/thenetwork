import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a zhongruanist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a zhongruanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 zhongruanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two zhongruanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted zhongruanists start a gig, refused zhongruanists do not supply category or count", () => {
  expect(isGigCommand("need 2 zhongruanists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a zhongruanist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no zhongruanists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two zhongruanists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two zhongruanists?")).toBe(false);
});

test("a zhongruanist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three zhongruanists").slots).toBeUndefined();
  expect(parseGigPosting("need a zhongruanist to serve 12 people").slots).toBeUndefined();
});
