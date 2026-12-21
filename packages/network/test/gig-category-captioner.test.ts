import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a captioner gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a captioner in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 captioners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two captioners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two captioners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for captioners", () => {
  expect(parseGigPosting("not two captioners, need three transcribers")).toMatchObject({ slots: 3, category: "writing_ops" });
  expect(parseGigPosting("need a transcriber to help three captioners").slots).toBeUndefined();
  expect(isGigCommand("Do you need two captioners?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
