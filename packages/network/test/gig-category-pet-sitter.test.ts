import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pet sitter gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a pet sitter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pet sitters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two pet sitters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two pet sitters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for pet sitters", () => {
  expect(parseGigPosting("not two pet sitters, need three cleaners")).toMatchObject({ slots: 3, category: "labor_moving" });
  expect(parseGigPosting("need a cleaner to help three pet sitters").slots).toBeUndefined();
  expect(isGigCommand("Do you need two pet sitters?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
