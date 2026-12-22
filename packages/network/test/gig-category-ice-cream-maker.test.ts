import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ice cream maker gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need an ice cream maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice cream makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an ice-cream maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice-cream makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an ice cream-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice cream-makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an ice-cream-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 ice cream makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two ice-cream makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring an ice cream maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring ice cream makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 ice cream makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two ice cream makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for ice cream makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice cream making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice-cream making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ice cream-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an ice cream maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ice cream makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ice cream makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ice-cream making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ice cream making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: ice cream makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an ice cream maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an ice-cream maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream makers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice-cream making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ice cream-making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ice cream makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ice cream makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ice cream in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an ice cream maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need ice cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for ice-cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an ice cream maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring ice cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 ice cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two ice cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ice cream makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an ice cream maker?")).toBe(false);
});

test("audience-only ice cream makers do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two ice cream makers").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("audience ice cream makers with article/possessive do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for the ice cream makers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for my ice cream makers").category).toBeUndefined();
});
