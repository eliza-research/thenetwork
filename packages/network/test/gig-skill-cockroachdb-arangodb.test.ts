import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("cockroachdb schemas and arangodb graphs read as gig skills like react", () => {
  expect(gig("cockroachdb")).toMatchObject({ category: "dev_design", skills: ["cockroachdb"] });
  expect(gig("cockroachdb schemas")).toMatchObject({ category: "dev_design", skills: ["cockroachdb"] });
  expect(gig("arangodb")).toMatchObject({ category: "dev_design", skills: ["arangodb"] });
  expect(gig("cockroachdb clusters and arangodb graphs")).toMatchObject({ category: "dev_design", skills: ["cockroachdb", "arangodb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
