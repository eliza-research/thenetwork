import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a roast cook gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a roast cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need roast cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a roast-cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need roast-cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 roast cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two roast-cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a roast cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring roast cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 roast cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two roast cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for roast cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need roast cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: seeking roast cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need roast cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need roast-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a roast cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three roast cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no roast cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no roast cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no roast-cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not roast cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: roast cooks are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a roast cook is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a roast-cook isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks won't ever be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast-cooking isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a roast cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need roast cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks will no longer be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: roast cooks never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a roast in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cook in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a roast cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for roast-cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a roast cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need roast cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two roast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a roast cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
