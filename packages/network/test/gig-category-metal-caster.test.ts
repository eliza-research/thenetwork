import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a metal caster gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a metal caster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metal casters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a metal-caster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metal-casters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a metalcaster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metalcasters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 metal casters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two metal-casters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a metal caster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring metal casters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 metal casters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for metal casters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metal casting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metal-casting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need metalcasting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a metal caster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three metal casters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no metal casters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no metal casting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no metal-casting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not metal casting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: metal casters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casters no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, metal casters not needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, metal casters no longer required")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: a metal caster is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a metal-caster isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal-casting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal casting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a metalcasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need metalcastingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need metal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a caster in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a metal caster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need metal casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for metal-casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a metal caster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring metal casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 metal casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two metal casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two metal casters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a metal caster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
