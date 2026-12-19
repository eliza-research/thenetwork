import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cimbalist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a cimbalist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cimbalists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cimbalists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted cimbalists start a gig, refused cimbalists do not supply category or count", () => {
  expect(isGigCommand("need 2 cimbalists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a cimbalist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cimbalists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two cimbalists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two cimbalists?")).toBe(false);
});

test("a cimbalist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three cimbalists").slots).toBeUndefined();
  expect(parseGigPosting("need a cimbalist to serve 12 people").slots).toBeUndefined();
});
