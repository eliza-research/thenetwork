import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a paralegal gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a paralegal in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 paralegals in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two paralegals in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two paralegals in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for paralegals", () => {
  expect(parseGigPosting("not two paralegals, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three paralegals").slots).toBeUndefined();
  expect(isGigCommand("Do you need two paralegals?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
