import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("vue and sql read as gig skills like react and python", () => {
  expect(parseGigPosting("post a gig: vue developer in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", skills: ["vue"] });
  expect(parseGigPosting("post a gig: vue.js developer in Brooklyn, $50/hr").skills).toEqual(["vue"]);
  expect(parseGigPosting("post a gig: sql developer in Brooklyn, $50/hr").skills).toEqual(["sql"]);
  expect(parseGigPosting("post a gig: vue and sql developer in Brooklyn, $50/hr").skills).toEqual(["vue", "sql"]);
});

test("existing gig skills are unchanged", () => {
  expect(parseGigPosting("post a gig: react developer in Brooklyn, $50/hr").skills).toEqual(["react"]);
  expect(parseGigPosting("post a gig: python developer in Brooklyn, $50/hr").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: mysql developer in Brooklyn, $50/hr").skills ?? []).not.toContain("sql");
});
