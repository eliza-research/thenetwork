import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a material handler gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a material handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 material handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two material handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a materials handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a material-handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need material handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a material handler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three material handlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no material handlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a material handlerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a handler in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two material handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a material handler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("an explicitly excluded material-handling duty does not determine the category", () => {
  const draft = parseGigPosting("post a gig: need a receptionist in Brooklyn, $50/hr; no material handling required");
  expect(draft.title).toBe("receptionist");
  expect(draft.category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a receptionist in Brooklyn, $50/hr; material handling not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a receptionist in Brooklyn, $50/hr, without materials-handling").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need material handling in Brooklyn, $50/hr").category).toBe("labor_moving");
});
