import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pinstriper gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a pinstriper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need pinstripers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a pin striper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a pin-striper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pin stripers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two pin stripers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need pinstriping in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need pin striping in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need pin-striping in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pin striper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pin stripers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pin stripers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pinstriping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pin striping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pin striping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not pin-striping").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a pinstriping instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a pin-striping tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a pin striping trainer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a pinstriperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pin stripingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a striper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pin striper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pinstriper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pin stripers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pin striper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
