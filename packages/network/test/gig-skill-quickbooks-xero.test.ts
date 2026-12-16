import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("quickbooks and xero read as writing_ops gig skills like data entry", () => {
  expect(gig("quickbooks")).toMatchObject({ category: "writing_ops", skills: ["quickbooks"] });
  expect(gig("xero")).toMatchObject({ category: "writing_ops", skills: ["xero"] });
  expect(gig("quickbooks and xero")).toMatchObject({ category: "writing_ops", skills: ["quickbooks", "xero"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("bookkeeper").category).toBe("writing_ops");
});
