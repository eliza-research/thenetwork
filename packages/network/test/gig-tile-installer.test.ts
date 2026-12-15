import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a tile installer gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a tile installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tile installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need a tile installer in Brooklyn, $50/hr")).toBe(true);
});

test("a stated tile installer count reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 tile installers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two tile installers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 tilers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need 2 tile installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need 2 tile installers?")).toBe(false);
});

test("a tile installer offering work reads as an offering intent", () => {
  expect(parseNaturalGigIntent("I'm a tile installer offering tile installation in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(parseNaturalGigIntent("offering tile installation in Brooklyn")).toMatchObject({ side: "offering" });
});

test("bare tile and lookalikes do not read as a tile installer gig", () => {
  expect(parseGigPosting("post a gig: need a tile in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tile installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tile in Brooklyn, $50/hr")).toBe(false);
});
