import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a food taster gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a food taster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need food tasters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a food-taster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need food-tasters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 food tasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two food-tasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a food taster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring food tasters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 food tasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two food tasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for food tasters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need food tasting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need food-tasting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a food taster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three food tasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no food tasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no food tasting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no food-tasting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not food tasting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: food tasters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a food taster is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a food-taster isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasters won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food-tasting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: food tasting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a food tasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need food tastingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need food in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a taster in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a food taster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need food tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for food-tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a food taster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring food tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 food tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two food tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two food tasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need food tasting in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for food tasting in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking food-tasting in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring food tasting in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a food taster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
