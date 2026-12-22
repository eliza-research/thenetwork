import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a broiler cook gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a broiler cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need broiler cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a broiler-cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need broiler-cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 broiler cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two broiler-cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a broiler cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring broiler cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 broiler cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two broiler cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for broiler cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need broiler cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need broiler-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a broiler cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three broiler cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no broiler cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no broiler cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no broiler-cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not broiler cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: broiler cooks are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a broiler cook is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a broiler-cook isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooks won't ever be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler-cooking isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: broiler cooking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a broiler cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need broiler cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a broiler in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cook in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a broiler cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need broiler cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for broiler-cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a broiler cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring broiler cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 broiler cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two broiler cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two broiler cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a broiler cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare singular broiler cook is a gig command", () => {
  expect(isGigCommand("need broiler cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking broiler cook in Brooklyn")).toBe(true);
});
