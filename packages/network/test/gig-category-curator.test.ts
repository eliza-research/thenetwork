import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a curator gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a curator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("curators are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 curators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two curators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a curator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no curators needed").category).toBeUndefined();
  expect(isGigCommand("need a curator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 curators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a curator?")).toBe(false);
});

test("a curator lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a curatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a curatorx in Brooklyn")).toBe(false);
});
