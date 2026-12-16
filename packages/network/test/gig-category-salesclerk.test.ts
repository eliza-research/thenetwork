import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a salesclerk gig reads as event_staff like a server gig", () => {
  expect(parseGigPosting("post a gig: need a salesclerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sales clerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sales clerks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two salesclerks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a salesclerk request starts a gig and a refused one does not supply category or count", () => {
  expect(isGigCommand("need a sales clerk in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 salesclerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sales clerk?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a sales clerk")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no sales clerks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a salesclerkx in Brooklyn, $50/hr").category).toBeUndefined();
});
