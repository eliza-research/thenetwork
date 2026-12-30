import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a crane operator gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a crane operator in Brooklyn, $65/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 crane operators in Brooklyn, $65/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $65/hr").category).toBe("labor_moving");
});

test("a counted crane operator request reads as slots with its skill and starts gig intake", () => {
  expect(parseGigPosting("need 2 crane operators in Brooklyn, $65/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving", skills: ["crane_operation"] });
  expect(isGigCommand("need a crane operator in Brooklyn, $65/hr")).toBe(true);
  expect(isGigCommand("need two crane operators in Brooklyn, $65/hr")).toBe(true);
});

test("a crane operator offering reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a crane operator offering crane operation in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["crane_operation"] });
});

test("a bare crane or a crane operator lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a crane in Brooklyn, $65/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a crane operatorx in Brooklyn, $65/hr").category).toBeUndefined();
});
