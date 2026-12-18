import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ngonist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a ngonist in Brooklyn, $50/hr"))
    .toMatchObject({ title: "ngonist", category: "creative", rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted ngonists read as slots like other counted gig roles", () => {
  expect(isGigCommand("need 2 ngonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 ngonists in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two ngonists in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "creative" });
});

test("a question about ngonists is not a gig command and a refused ngonist does not set the category", () => {
  expect(isGigCommand("Do you need two ngonists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr, no ngonist needed"))
    .toMatchObject({ title: "bartender", category: "event_staff" });
});

test("a stated ngonist role takes priority over a skill preference", () => {
  expect(parseGigPosting("post a gig: need a ngonist in Brooklyn, $50/hr, photography experience a plus"))
    .toMatchObject({ title: "ngonist", category: "creative" });
});
