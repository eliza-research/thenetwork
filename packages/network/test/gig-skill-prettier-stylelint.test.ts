import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("prettier configs and stylelint checks read as gig skills like react", () => {
  expect(gig("prettier configs")).toMatchObject({ category: "dev_design", skills: ["prettier"] });
  expect(gig("prettier checks")).toMatchObject({ category: "dev_design", skills: ["prettier"] });
  expect(gig("stylelint")).toMatchObject({ category: "dev_design", skills: ["stylelint"] });
  expect(gig("prettier configs and stylelint checks")).toMatchObject({ category: "dev_design", skills: ["prettier", "stylelint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("prettier").skills).toBeUndefined();
});
