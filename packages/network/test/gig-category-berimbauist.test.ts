import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a berimbauist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a berimbauist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 berimbauists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a berimbau player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two berimbau players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("berimbauist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two berimbauists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a berimbauist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no berimbauists needed").category).toBeUndefined();
  expect(isGigCommand("need a berimbauist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 berimbauists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a berimbauist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
