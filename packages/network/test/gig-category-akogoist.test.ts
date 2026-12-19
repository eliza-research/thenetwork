import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an akogoist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an akogoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 akogoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two akogoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted akogoists start a gig, refused akogoists do not supply category or count", () => {
  expect(isGigCommand("need 2 akogoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an akogoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no akogoists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two akogoists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two akogoists?")).toBe(false);
});

test("an akogoist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three akogoists").slots).toBeUndefined();
  expect(parseGigPosting("need an akogoist to serve 12 people").slots).toBeUndefined();
});
