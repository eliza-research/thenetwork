import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kholist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a kholist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a khol player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kholists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two khol players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted kholists start a gig, refused kholists do not supply category or count", () => {
  expect(isGigCommand("need 2 kholists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a kholist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two kholists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two kholists?")).toBe(false);
});

test("a kholist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three kholists").slots).toBeUndefined();
  expect(parseGigPosting("need a kholist to serve 12 people").slots).toBeUndefined();
});
