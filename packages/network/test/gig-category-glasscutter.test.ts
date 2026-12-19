import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a glasscutter gig reads as labor_moving like other glazing gigs", () => {
  expect(parseGigPosting("post a gig: need a glasscutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a glass cutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 glasscutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two glass cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a glazier in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted glasscutters start a gig, refused glasscutters do not supply category or count", () => {
  expect(isGigCommand("need 2 glasscutters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a glasscutter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no glasscutters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two glasscutters, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two glasscutters?")).toBe(false);
});

test("a glasscutter audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three glasscutters").slots).toBeUndefined();
  expect(parseGigPosting("need a glasscutter to serve 12 people").slots).toBeUndefined();
});
