import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("faunadb queries and surrealdb schemas read as gig skills like react", () => {
  expect(gig("faunadb")).toMatchObject({ category: "dev_design", skills: ["faunadb"] });
  expect(gig("faunadb queries")).toMatchObject({ category: "dev_design", skills: ["faunadb"] });
  expect(gig("surrealdb")).toMatchObject({ category: "dev_design", skills: ["surrealdb"] });
  expect(gig("faunadb collections and surrealdb schemas")).toMatchObject({ category: "dev_design", skills: ["faunadb", "surrealdb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
