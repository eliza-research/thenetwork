import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a thatcher gig reads like a handyman gig", () => {
  expect(isGigCommand("need a thatcher in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need 2 thatchers in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need two thatchers in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("Do you need two thatchers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 thatchers in Brooklyn, $80/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("post a gig: need two thatchers in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a thatcher in Brooklyn, $80/hr").category).toBe("labor_moving");
});

test("a thatcher offering roof thatching reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a thatcher offering roof thatching in Brooklyn, $80/hr")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
});
