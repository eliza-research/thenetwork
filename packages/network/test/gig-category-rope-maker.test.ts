import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a rope maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a rope maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ropemaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a rope-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a rope_maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 rope makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two rope makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need rope making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ropemaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope_making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need rope maker work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a rope maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three rope makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no rope makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no rope making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no rope work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not rope making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not rope-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a rope makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ropemakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need rope in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a rope maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ropemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two rope makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a rope maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
