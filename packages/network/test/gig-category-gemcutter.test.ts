import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gemcutter gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a gemcutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 gemcutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two gem cutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need gem-cutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need gem cutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gemcutter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three gemcutters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no gemcutters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gemcutterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two gemcutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a gemcutter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("gem cutting activity form is labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need gem cutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need gemcutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
});
