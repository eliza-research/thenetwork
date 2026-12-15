import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a beekeeper gig reads like other counted trade gigs", () => {
  expect(isGigCommand("need a beekeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 beekeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two beekeepers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a beekeeper in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", skills: ["beekeeping"] });
  expect(parseGigPosting("post a gig: need 2 beekeepers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", slots: 2, skills: ["beekeeping"] });
  expect(parseGigPosting("need two beekeepers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a beekeeper offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a beekeeper offering hive removal"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["beekeeping"] });
});

test("a beekeeper question is not a gig command", () => {
  expect(isGigCommand("Do you need two beekeepers?")).toBe(false);
});
