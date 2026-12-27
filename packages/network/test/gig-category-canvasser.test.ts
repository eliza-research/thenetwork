import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a canvasser gig reads as event_staff like a brand ambassador", () => {
  expect(parseGigPosting("post a gig: need a canvasser in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need canvassers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need canvassing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need two canvassers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

test("a canvasser lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a canvasserx in Brooklyn, $50/hr").category).toBeUndefined();
});
