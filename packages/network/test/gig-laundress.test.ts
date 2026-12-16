import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a laundress gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a laundress in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 laundresses in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two laundresses in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two freelance laundresses in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("laundress requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a laundress in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 laundresses in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two laundresses in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two laundresses?")).toBe(false);
  expect(parseGigPosting("post a gig: need a laundress in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a laundress offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a laundress offering laundry services in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "labor_moving", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("refused or audience laundresses do not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no laundresses needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a laundress")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for laundresses").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a laundressx in Brooklyn, $50/hr").category).toBeUndefined();
});
