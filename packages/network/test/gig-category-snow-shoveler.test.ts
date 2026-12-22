import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a snow shoveler gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a snow shoveler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow shovelers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow-shoveler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 snow shovelers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two snow shovelers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a snow shoveler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring snow shovelers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 snow shovelers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two snow shovelers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for snow shovelers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow shoveling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow-shoveling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a snow shoveler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three snow shovelers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two snow shovelers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two snow shovelers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no snow shovelers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no snow shoveling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not snow shoveling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: snow shovelers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a snow shoveler is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a snow-shoveler isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers will never be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shovelers won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shoveling is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow shoveling isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: snow-shoveling is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three snow shovelers in Brooklyn aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three snow shovelers in Brooklyn aren't needed").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three snow shovelers in Brooklyn are needed").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow shovelerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need snow shovelingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need snow in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a snow shoveler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need snow shoveler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need snow shoveling in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a snow shoveler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two snow shovelers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a snow shoveler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
