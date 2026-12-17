import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pandeirista gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a pandeirista in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pandeiristas in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two pandeiristas in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("pandeirista start, refused, and other categories", () => {
  expect(isGigCommand("need a pandeirista in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pandeiristas in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pandeirista?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a pandeirista")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no pandeiristas needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});
