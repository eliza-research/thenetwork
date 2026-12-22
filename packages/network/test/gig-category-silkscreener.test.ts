import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a silkscreener gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a silkscreener in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silkscreeners in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a silk screener in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a silk-screener in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 silkscreeners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two silk screeners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need silkscreening in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silk screening in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silk-screening in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silkscreen printing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silk-screen printing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a silkscreener")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three silkscreeners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no silkscreeners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no silkscreening needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no silk-screening needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not silkscreening")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not silk-screen printing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a silkscreenerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need silkscreeningx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need silk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a screener in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a silkscreener in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a silk-screener in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a silkscreen printer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 silkscreen printers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a silk-screen printer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a silk screen print in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need silk screen prints in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tutors, not a silkscreen printer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not silk screen prints").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a printer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two silkscreeners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a silkscreener?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
