import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("questdb queries and memgraph schemas read as gig skills like react", () => {
  expect(gig("questdb")).toMatchObject({ category: "dev_design", skills: ["questdb"] });
  expect(gig("questdb queries")).toMatchObject({ category: "dev_design", skills: ["questdb"] });
  expect(gig("memgraph")).toMatchObject({ category: "dev_design", skills: ["memgraph"] });
  expect(gig("questdb tables and memgraph schemas")).toMatchObject({ category: "dev_design", skills: ["questdb", "memgraph"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
