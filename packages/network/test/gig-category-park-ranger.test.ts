import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a park ranger gig reads as labor_moving like a groundskeeper gig", () => {
  expect(parseGigPosting("post a gig: need a park ranger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need park rangers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a park-ranger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need park-rangers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 park rangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two park-rangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a park ranger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring park rangers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 park rangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for park rangers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need park ranging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need park-ranging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a park ranger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three park rangers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no park rangers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no park ranging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no park-ranging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not park ranging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: park rangers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a park ranger is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a park-ranger isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a park ranger will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park ranging is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park-ranging isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park ranging is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park ranging not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park ranging won't be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, park rangers are not needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a park rangerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need park rangingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ranger in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a park in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a park ranger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need park rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for park-rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a park ranger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring park rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 park rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two park rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two park rangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a park ranger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("will-no-longer and never park ranger refusals are stripped", () => {
  expect(parseGigPosting("post a gig: park rangers will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park ranging will no longer be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: park rangers won't ever be required").category).toBeUndefined();
});
