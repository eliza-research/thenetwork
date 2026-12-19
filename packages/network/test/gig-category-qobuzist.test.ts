import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a qobuzist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a qobuzist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted qobuzists read as slots and start a gig like the singular form", () => {
  expect(isGigCommand("need a qobuzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 qobuzists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two qobuzists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("need a qobuzist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "qobuzist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a refused qobuzist does not set the category, and lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr, not a qobuzist").category)
    .toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, not a qobuzist").category)
    .toBeUndefined();
  expect(parseGigPosting("post a gig: need a qobuzistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need qobuz in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a qobuzist?")).toBe(false);
});
