import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("clickhouse queries and duckdb schemas read as gig skills like react", () => {
  expect(gig("clickhouse")).toMatchObject({ category: "dev_design", skills: ["clickhouse"] });
  expect(gig("clickhouse queries")).toMatchObject({ category: "dev_design", skills: ["clickhouse"] });
  expect(gig("duckdb")).toMatchObject({ category: "dev_design", skills: ["duckdb"] });
  expect(gig("clickhouse tables and duckdb schemas")).toMatchObject({ category: "dev_design", skills: ["clickhouse", "duckdb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
