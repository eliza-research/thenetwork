import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("yugabyte clusters and dynamodb tables read as gig skills like react", () => {
  expect(gig("yugabyte")).toMatchObject({ category: "dev_design", skills: ["yugabyte"] });
  expect(gig("yugabyte clusters")).toMatchObject({ category: "dev_design", skills: ["yugabyte"] });
  expect(gig("dynamodb")).toMatchObject({ category: "dev_design", skills: ["dynamodb"] });
  expect(gig("yugabyte schemas and dynamodb tables")).toMatchObject({ category: "dev_design", skills: ["yugabyte", "dynamodb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
