import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a canvasser gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a canvasser in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need canvassers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need canvassing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("counted canvassers get slots and a bare need is a gig command", () => {
  expect(parseGigPosting("post a gig: need two canvassers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a canvasser")).toBe(true);
});

test("refused, audience-only and instructor canvasser mentions do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: canvassers aren't needed in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two canvassers in Brooklyn, $50/hr").category).not.toBe("event_staff");
  expect(parseGigPosting("post a gig: need a canvasser instructor in Brooklyn, $50/hr").category).not.toBe("event_staff");
});
