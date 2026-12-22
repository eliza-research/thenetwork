import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mapmaker gig reads as dev_design like a designer gig", () => {
  expect(parseGigPosting("post a gig: need a mapmaker in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need mapmakers in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a map-maker in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need map-makers in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a map maker in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 map makers in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need two map-makers in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need mapmaking in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need map-making in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need map making in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mapmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mapmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mapmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mapmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not map-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: mapmakers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mapmakers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mapmakers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a mapmaker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mapmaking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: map-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: map-making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mapmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mapmakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a map in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mapmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need mapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for map-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a mapmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring mapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 map makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two mapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mapmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, mapmakers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: mapmakers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mapmakers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, mapmakers no longer needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: mapmakers not required").category).toBeUndefined();
});
