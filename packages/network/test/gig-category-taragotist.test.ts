import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a taragotist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a taragotist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 taragotists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a taragot player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two taragot players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("taragotist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two taragotists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a taragotist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no taragotists needed").category).toBeUndefined();
  expect(isGigCommand("need a taragotist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 taragotists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a taragotist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
