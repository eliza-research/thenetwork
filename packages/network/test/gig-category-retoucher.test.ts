import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a retoucher gig reads as photography, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a retoucher in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need 2 retouchers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
  expect(isGigCommand("need two retouchers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two retouchers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
});

test("the requested count belongs to the worker role for retouchers", () => {
  expect(parseGigPosting("not two retouchers, need three photographers")).toMatchObject({ slots: 3, category: "photography" });
  expect(parseGigPosting("need a photographer to help three retouchers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two retouchers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
