import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bongoist gig is categorized as creative", () => {
  expect(parseGigPosting("post a gig: need a bongoist in Brooklyn, $50/hr")).toMatchObject({ title: "bongoist", category: "creative" });
  expect(parseGigPosting("post a gig: need 2 bongoists in Brooklyn, $50/hr").category).toBe("creative");
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a cleaner, $50/hr in Brooklyn, confirm in writing").category).toBeUndefined();
});
