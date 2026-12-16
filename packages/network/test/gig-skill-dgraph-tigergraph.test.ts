import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("dgraph queries and tigergraph schemas read as gig skills like react", () => {
  expect(gig("dgraph")).toMatchObject({ category: "dev_design", skills: ["dgraph"] });
  expect(gig("dgraph queries")).toMatchObject({ category: "dev_design", skills: ["dgraph"] });
  expect(gig("tigergraph")).toMatchObject({ category: "dev_design", skills: ["tigergraph"] });
  expect(gig("dgraph clusters and tigergraph schemas")).toMatchObject({ category: "dev_design", skills: ["dgraph", "tigergraph"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
