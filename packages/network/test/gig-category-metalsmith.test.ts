import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a metalsmith gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a metalsmith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metalsmiths in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a metal-smith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metal-smiths in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a metal smith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metal smiths in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 metalsmiths in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two metal-smiths in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a metalsmith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring metalsmiths in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 metalsmiths in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two metalsmiths in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for metalsmiths in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metalsmithing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metal-smithing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need metal smithing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a metalsmith")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three metalsmiths").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no metalsmiths needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no metalsmithing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no metal-smithing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not metalsmithing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: metalsmiths are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a metalsmith is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a metal-smith isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmithing is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metal-smithing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmithing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a metalsmithx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need metalsmithingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need metal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smith in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a metalsmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need metalsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for metal-smiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a metalsmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring metalsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 metalsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two metalsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two metalsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a metalsmith?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("never-refusals and bare singular metalsmith", () => {
  expect(parseGigPosting("post a gig: metalsmiths are never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a metalsmith never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: metalsmiths won't ever be required").category).toBeUndefined();
  expect(isGigCommand("need metal smith in Brooklyn")).toBe(true);
});
