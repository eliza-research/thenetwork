import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coat check attendant gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a coat check attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a coat-check attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 coat check attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two coat-check attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need coat-checking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coat check attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coat check attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coat check attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coat-checking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coat check needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not coat-checking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need coat-checkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a coat check attendant in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two coat check attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coat check attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test.each([
  ["need a coat  check attendant in Brooklyn, $50/hr", 1],
  ["need 2 coat-check  attendants in Brooklyn, $50/hr", 2],
  ["need two coat\tcheck attendants in Brooklyn, $50/hr", 2],
])("routes %j through gig intake", (message, slots) => {
  expect(parseGigPosting(message)).toMatchObject(
    slots === 1 ? { category: "event_staff" } : { category: "event_staff", slots },
  );
  expect(isGigCommand(message)).toBe(true);
});

test("routes one-space, uppercase and freelance controls and rejects questions and blank input", () => {
  expect(isGigCommand("WE NEED A COAT-CHECK ATTENDANT in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for one freelance coat check attendant in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coat-check attendant?")).toBe(false);
  expect(isGigCommand("  ")).toBe(false);
});
