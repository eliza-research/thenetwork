import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ghostwriter gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a ghostwriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 ghostwriters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two ghostwriters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two ghostwriters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for ghostwriters", () => {
  expect(parseGigPosting("not two ghostwriters, need three writers")).toMatchObject({ slots: 3, category: "writing_ops" });
  expect(parseGigPosting("need a writer to help three ghostwriters").slots).toBeUndefined();
  expect(isGigCommand("Do you need two ghostwriters?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
