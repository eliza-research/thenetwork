import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oysterman gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need an oysterman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need oystermen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an oyster-man in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need oyster-men in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an oyster man in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need oyster men in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 oystermen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two oyster-men in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring an oysterman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring oystermen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 oystermen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for oystermen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need oystering in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need oyster-ing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an oysterman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three oystermen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no oystermen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no oystering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no oyster-ing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not oystering")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: oystermen are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystermen aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystermen are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an oysterman is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an oyster-man isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystermen not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystermen will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystermen won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystering is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oyster-ing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystering is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystering not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an oystermanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need oysteringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need oysters in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a man in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an oysterman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need oystermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for oyster-men in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an oysterman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring oystermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 oystermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two oystermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two oystermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an oysterman?")).toBe(false);
});

test("bare no-longer refusal for oystermen", () => {
  expect(parseGigPosting("post a gig: oystermen no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: oystering no longer required").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
