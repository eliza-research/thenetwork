import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coppersmith gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a coppersmith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 coppersmiths in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two coppersmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two coppersmiths in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for coppersmiths", () => {
  expect(parseGigPosting("not two coppersmiths, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three coppersmiths").slots).toBeUndefined();
  expect(isGigCommand("Do you need two coppersmiths?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
