import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a guiroist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a guiroist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a güiroist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 güiroists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("guiroists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 guiroists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two güiroists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a guiroist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a güiroist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 güiroists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a güiroist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no guiroists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no güiroists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
