import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dog handler gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a dog handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog handlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a dog-handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog-handlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dog handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dog-handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a dog handler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring dog handlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 dog handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two dog handlers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for dog handlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dog-handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("hiring dog handlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dog handler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dog handlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two dog handlers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two dog handlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for a dog handler").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog handlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dog-handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not dog handling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: dog handlers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a dog handler is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a dog-handler isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handlers won't ever be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog handling is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dog-handling isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three dog handlers in Brooklyn aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three dog handlers in Brooklyn aren't needed").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three dog handlers in Brooklyn")).toMatchObject({ category: "labor_moving", slots: 3 });
  expect(parseGigPosting("post a gig: need a dog handlerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need dog handlingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a handler in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dog in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dog handler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need dog handler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need dog handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for dog-handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need dog handling in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a dog handler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring dog handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 dog handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two dog handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two dog handlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dog handler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
