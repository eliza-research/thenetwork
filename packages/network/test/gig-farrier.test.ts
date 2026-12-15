import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a farrier gig reads like a carpenter gig", () => {
  expect(isGigCommand("need a farrier in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need 2 farriers in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need two farriers in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("Do you need two farriers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 farriers in Brooklyn, $80/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("post a gig: need two farriers in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a farrier in Brooklyn, $80/hr").category).toBe("labor_moving");
});

test("a farrier offering horseshoeing reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a farrier offering horseshoeing in Brooklyn, $80/hr")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
});
