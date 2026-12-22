import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a noodle maker gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a noodle maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodle makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a noodle-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodle-makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a noodlemaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodlemakers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 noodle makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two noodle-makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a noodle maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring noodle makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 noodle makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two noodlemakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for noodle makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodle-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodle making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need noodlemaking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a noodle maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three noodle makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no noodle makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no noodle-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no noodlemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not noodle-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: noodle makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a noodle maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a noodle-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle-making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodlemaking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle-making not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle makers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: noodle-making will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a noodle makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need noodle-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need noodles in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a noodle maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need noodle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for noodle-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a noodle maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring noodle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 noodle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two noodle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two noodle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a noodle maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
