import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("yugabytedb clusters and singlestore tables read as gig skills like react", () => {
  expect(gig("yugabytedb")).toMatchObject({ category: "dev_design", skills: ["yugabytedb"] });
  expect(gig("yugabytedb clusters")).toMatchObject({ category: "dev_design", skills: ["yugabytedb"] });
  expect(gig("singlestore")).toMatchObject({ category: "dev_design", skills: ["singlestore"] });
  expect(gig("yugabytedb tables and singlestore pipelines")).toMatchObject({ category: "dev_design", skills: ["yugabytedb", "singlestore"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("yugabytedb clusters not required").category).toBeUndefined();
  expect(gig("yugabytedb clusters not required").skills).toBeUndefined();
  expect(gig("declined singlestore tables").category).toBeUndefined();
  expect(gig("declined singlestore tables").skills).toBeUndefined();
  expect(gig("yugabytedb clusters are not required").category).toBeUndefined();
  expect(gig("yugabytedb clusters are not required").skills).toBeUndefined();
  expect(gig("singlestore tables are not required").category).toBeUndefined();
  expect(gig("singlestore tables are not required").skills).toBeUndefined();
  expect(gig("declined the singlestore tables").category).toBeUndefined();
  expect(gig("declined the singlestore tables").skills).toBeUndefined();
});
