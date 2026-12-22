import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a haymaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a haymaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 haymakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two haymakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need haymaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hay-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hay_making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hay making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaking work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaking-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymakingwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaking_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaker work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaker-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need haymaker working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a haymaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three haymakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no haymakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no haymaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no haymaking work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not haymaking work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not haymaking-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not haymakingwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not haymaking_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not hay-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a haymakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need haymakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hay in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("Post a gig: need a helper to count inventory in Brooklyn, $50/hr. Haymaking work is not required.").category).toBeUndefined();
  expect(parseGigPosting("Post a gig: need a helper to count inventory in Brooklyn, $50/hr. No haymaking work needed.").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need haymaking work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need a haymaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two haymakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a haymaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
