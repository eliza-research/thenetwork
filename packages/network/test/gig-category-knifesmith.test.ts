import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a knifesmith gig reads as labor_moving like a locksmith gig", () => {
  expect(parseGigPosting("post a gig: need a knifesmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need knifesmiths in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a knife smith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a knife-smith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 knifesmiths in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two knife smiths in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need knifesmithing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need knife smithing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need knife-smithing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a knifesmith")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three knifesmiths").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no knifesmiths needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no knifesmithing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no knife smithing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not knifesmithing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not knife-smithing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knifesmithx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need knifesmithingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a knife in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smith in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a knifesmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a knife smith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two knifesmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a knifesmith?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a knifesmithing tutor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knife smithing tutor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knife-smithing tutor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knifesmith tutor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knife smith instructor").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a knife-smith trainer").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
