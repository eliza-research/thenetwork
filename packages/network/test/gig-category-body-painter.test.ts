import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a body painter gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a body painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need body painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a body-painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need body-painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 body painters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two body-painters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a body painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring body painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 body painters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for body painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need body painting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need body-painting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a body painter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three body painters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no body painters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no body painting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no body-painting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not body painting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: body painters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a body painter is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a body-painter isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body-painting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painting not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a body painter will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painting won't be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a body painterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need body paintingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need body in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need paint in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a body painter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need body painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for body-painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a body painter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring body painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 body painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two body painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two body painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a body painter?")).toBe(false);
});

test("never and will-no-longer refusal frames for body painters", () => {
  expect(parseGigPosting("post a gig: body painters are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painting is never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: body painters won't ever be required").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
