import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a data entry clerk gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a data entry clerk in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 data entry clerks in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two data entry clerks in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two data entry clerks in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for data entry clerks", () => {
  expect(parseGigPosting("not two data entry clerks, need three assistants")).toMatchObject({ slots: 3, category: "writing_ops" });
  expect(parseGigPosting("need an assistant to help three data entry clerks").slots).toBeUndefined();
  expect(isGigCommand("Do you need two data entry clerks?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
