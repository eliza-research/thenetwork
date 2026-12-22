import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pasta maker gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a pasta maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pasta makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pasta-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pastamaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pasta makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pasta makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pasta making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pasta-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pastamaking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pasta maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pasta makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pasta makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pasta making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pasta making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: pasta makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pasta makers are not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pasta making is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pasta making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pasta makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pasta makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pasta in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pasta maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a pasta maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pasta maker?")).toBe(false);
});

test("counted hiring and contracted-refusal pasta maker forms", () => {
  expect(isGigCommand("hiring 2 pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two pasta makers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: pasta makers aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pasta making is no longer needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
