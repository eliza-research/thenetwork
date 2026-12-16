import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("cassandra schemas and neo4j graphs read as gig skills like react", () => {
  expect(gig("cassandra queries")).toMatchObject({ category: "dev_design", skills: ["cassandra"] });
  expect(gig("cassandra schemas")).toMatchObject({ category: "dev_design", skills: ["cassandra"] });
  expect(gig("neo4j")).toMatchObject({ category: "dev_design", skills: ["neo4j"] });
  expect(gig("cassandra clusters and neo4j graphs")).toMatchObject({ category: "dev_design", skills: ["cassandra", "neo4j"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("cassandra").skills).toBeUndefined();
});
