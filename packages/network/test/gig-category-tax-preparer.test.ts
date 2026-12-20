import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tax preparer gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a tax preparer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 tax preparers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two tax preparers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two tax preparers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for tax preparers", () => {
  expect(parseGigPosting("not two tax preparers, need three bookkeepers")).toMatchObject({ slots: 3, category: "writing_ops" });
  expect(parseGigPosting("need a bookkeeper to help three tax preparers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two tax preparers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bookkeeping in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
