import { expect, test } from "vitest";
import { parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a trade services gig reads as labor_moving like a painting gig", () => {
  expect(parseGigPosting("post a gig: need plumbing services in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need electrical work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpentry services in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need painting services in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("trade supplies stay unread as a gig category", () => {
  expect(parseGigPosting("post a gig: need plumbing supplies in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need electrical supplies in Brooklyn, $50/hr").category).toBeUndefined();
});

test("offering trade services reads as a gig offering like cleaning services", () => {
  expect(parseNaturalGigIntent("offering plumbing services in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("offering painting services in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("offering cleaning services in Brooklyn")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("available for plumbing work in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("I'm a plumber offering plumbing services")).toMatchObject({ side: "offering", category: "labor_moving" });
});
