import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a drummer gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a drummer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 drummers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two drummers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a drummer starts a gig and a refused drummer does not", () => {
  expect(isGigCommand("need a drummer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 drummers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a drummer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no drummers needed").category).toBeUndefined();
});

test("other gig categories are unchanged and lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a drummerx in Brooklyn, $50/hr").category).toBeUndefined();
});
