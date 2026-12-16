import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("scylladb schemas and timescaledb queries read as gig skills like react", () => {
  expect(gig("scylladb")).toMatchObject({ category: "dev_design", skills: ["scylladb"] });
  expect(gig("scylladb schemas")).toMatchObject({ category: "dev_design", skills: ["scylladb"] });
  expect(gig("timescaledb")).toMatchObject({ category: "dev_design", skills: ["timescaledb"] });
  expect(gig("scylladb tables and timescaledb queries")).toMatchObject({ category: "dev_design", skills: ["scylladb", "timescaledb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
