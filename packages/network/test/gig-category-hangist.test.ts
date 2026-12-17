import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hangist gig is categorized as creative", () => {
  expect(parseGigPosting("post a gig: need a hangist in Brooklyn, $50/hr")).toMatchObject({ title: "hangist", category: "creative" });
  expect(parseGigPosting("post a gig: need hangists in Brooklyn, $50/hr").category).toBe("creative");
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a cleaner, $50/hr in Brooklyn").category).toBeUndefined();
});
