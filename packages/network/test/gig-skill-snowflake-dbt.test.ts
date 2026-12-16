import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("snowflake warehouse and dbt models read as gig skills like python", () => {
  expect(gig("snowflake warehouse")).toMatchObject({ category: "dev_design", skills: ["snowflake"] });
  expect(gig("snowflake data")).toMatchObject({ category: "dev_design", skills: ["snowflake"] });
  expect(gig("dbt models")).toMatchObject({ category: "dev_design", skills: ["dbt"] });
  expect(gig("snowflake warehouse and dbt analytics")).toMatchObject({ category: "dev_design", skills: ["snowflake", "dbt"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("a snowflake decoration").skills).toBeUndefined();
  expect(gig("dbt therapy session").skills).toBeUndefined();
});
