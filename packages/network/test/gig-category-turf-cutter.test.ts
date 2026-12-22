import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a turf cutter gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a turf cutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turf cutters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a turf-cutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turf-cutters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a turfcutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turfcutters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 turf cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two turf-cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a turf cutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring turf cutters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 turf cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two turf cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for turf cutters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turf cutting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turf-cutting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need turfcutting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a turf cutter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three turf cutters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no turf cutters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no turf cutting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not turf cutting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: turf cutters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a turf cutter is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a turf-cutter isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters will never be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutters won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf-cutting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: turf cutting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a turf cutterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need turf cuttingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need turf in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cutter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a turf cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need turf cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for turf-cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need turf cutting in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a turf cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two turf cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a turf cutter?")).toBe(false);
});

test("audience-only turf cutters do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two turf cutters").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
