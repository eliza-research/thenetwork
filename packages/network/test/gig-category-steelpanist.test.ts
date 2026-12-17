import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a steelpanist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a steelpanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 steelpanists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("steelpanists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 steelpanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two steelpanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a steelpanist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 steelpanists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a steelpanist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no steelpanists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
