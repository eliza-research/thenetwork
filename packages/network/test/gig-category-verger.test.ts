import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a verger gig reads as event_staff like a hostess or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a verger in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 vergers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("vergers are counted and can start a gig command", () => {
  expect(parseGigPosting("post a gig: need 2 vergers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two vergers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(isGigCommand("need a verger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 vergers in Brooklyn, $50/hr")).toBe(true);
});

test("a refused verger or a lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a verger").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no vergers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a vergerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Need a verger?")).toBe(false);
  expect(isGigCommand("We don't need a verger in Brooklyn, $50/hr")).toBe(false);
});
