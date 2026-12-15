import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a shepherd gig reads as labor_moving with a shepherding skill", () => {
  const one = parseGigPosting("post a gig: need a shepherd in Brooklyn, $50/hr");
  expect(one.category).toBe("labor_moving");
  expect(one.skills).toContain("shepherding");
  expect(parseGigPosting("post a gig: need 2 shepherds in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need a shepherd in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 shepherds in Brooklyn")).toBe(true);
});

test("shepherd slots read from digit and spelled counts", () => {
  expect(parseGigPosting("post a gig: need 3 shepherds in Brooklyn, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need two shepherds in Brooklyn, $50/hr").slots).toBe(2);
});

test("a shepherd offering services reads as a natural gig offer", () => {
  const offer = parseNaturalGigIntent("I'm a shepherd offering herding help this weekend");
  expect(offer?.side).toBe("offering");
  expect(offer?.category).toBe("labor_moving");
  expect(offer?.skills).toContain("shepherding");
});

test("a question or a refused shepherd is not a gig request", () => {
  expect(isGigCommand("need a shepherd in Brooklyn?")).toBe(false);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, not 2 shepherds, $50/hr").slots).toBeUndefined();
});

test("a german shepherd dog does not read as a shepherd gig", () => {
  const dog = parseGigPosting("post a gig: need a german shepherd in Brooklyn, $50/hr");
  expect(dog.category).toBeUndefined();
  expect(dog.skills ?? []).not.toContain("shepherding");
  expect(isGigCommand("need a german shepherd in Brooklyn")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 german shepherds in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shepherdx in Brooklyn, $50/hr").category).toBeUndefined();
});
