import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a treeworker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a treeworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need treeworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tree-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tree worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 treeworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tree-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a treeworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring treeworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 treeworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two treeworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for treeworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need treework in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need treeworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tree working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a treeworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three treeworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no treeworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no treework needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tree-working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not treework")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: treeworkers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a treeworker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a tree-worker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworkers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treework is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tree-working isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: treeworking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a treeworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need treeworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tree in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a treeworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need treeworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for tree-workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a treeworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring treeworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 treeworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two treeworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two treeworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a treeworker?")).toBe(false);
});

test("a location does not turn a refused treeworker role into openings", () => {
  const { category, slots } = parseGigPosting("Post a gig: three treeworkers in Brooklyn aren't needed");
  expect({ category, slots }).toEqual({ category: undefined, slots: undefined });
  expect(parseGigPosting("Post a gig: need THREE TREE-WORKERS in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("multi-word locations do not turn a refused treeworker role into openings", () => {
  expect(parseGigPosting("Post a gig: three treeworkers in New York City aren't needed").category).toBeUndefined();
  expect(parseGigPosting("Post a gig: three treeworkers in Brooklyn, NY aren't needed").category).toBeUndefined();
});
