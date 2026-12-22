import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a milkmaid gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a milkmaid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a milk-maid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a milk maid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 milkmaids in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two milk-maids in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need milkmaiding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need milk-maiding in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a milkmaid")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three milkmaids").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no milkmaids needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no milkmaiding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not milkmaiding")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need milkmaidingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need milk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a milkmaid in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a milk-maid in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two milkmaids in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a milkmaid?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a maid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
