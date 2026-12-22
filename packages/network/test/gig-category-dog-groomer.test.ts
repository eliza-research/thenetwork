import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dog groomer gig reads as labor_moving like an animal caretaker gig", () => {
  expect(parseGigPosting("post a gig: need a dog groomer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog groomers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a dog-groomer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog-groomers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dog groomers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dog-groomers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a dog groomer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring dog groomers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 dog groomers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for dog groomers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog grooming in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog-grooming in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dog groomer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dog groomers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog groomers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog grooming needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog-grooming needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not dog grooming")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: dog groomers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog groomers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, dog groomers not needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, dog groomers no longer required")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: a dog groomer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a dog-groomer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog grooming is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog-grooming isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog grooming is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dog groomerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need dog groomingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dog in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a groomer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dog groomer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for dog-groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a dog groomer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dog groomer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
