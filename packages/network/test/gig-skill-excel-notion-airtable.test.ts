import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("microsoft excel, notion workspace, and airtable read as writing_ops gig skills like data entry", () => {
  expect(gig("microsoft excel")).toMatchObject({ category: "writing_ops", skills: ["excel"] });
  expect(gig("excel spreadsheet")).toMatchObject({ category: "writing_ops", skills: ["excel"] });
  expect(gig("notion workspace")).toMatchObject({ category: "writing_ops", skills: ["notion"] });
  expect(gig("airtable")).toMatchObject({ category: "writing_ops", skills: ["airtable"] });
  expect(gig("microsoft excel and airtable")).toMatchObject({ category: "writing_ops", skills: ["excel", "airtable"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("a notion of fairness").skills).toBeUndefined();
});
