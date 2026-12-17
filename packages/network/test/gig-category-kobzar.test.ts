import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kobzar gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kobzar in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kobzars in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 kobzari in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a kobza player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two kobza players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("kobzar count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two kobzars in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a kobzar")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no kobzars needed").category).toBeUndefined();
  expect(isGigCommand("need a kobzar in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a kobza player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kobzars in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kobzar?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
