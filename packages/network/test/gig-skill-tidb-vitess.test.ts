import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("tidb clusters and vitess shards read as gig skills like react", () => {
  expect(gig("tidb")).toMatchObject({ category: "dev_design", skills: ["tidb"] });
  expect(gig("tidb clusters")).toMatchObject({ category: "dev_design", skills: ["tidb"] });
  expect(gig("vitess")).toMatchObject({ category: "dev_design", skills: ["vitess"] });
  expect(gig("tidb tables and vitess shards")).toMatchObject({ category: "dev_design", skills: ["tidb", "vitess"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("tidb clusters not required").category).toBeUndefined();
  expect(gig("tidb clusters not required").skills).toBeUndefined();
  expect(gig("rejected vitess shards").category).toBeUndefined();
  expect(gig("rejected vitess shards").skills).toBeUndefined();
  expect(gig("tidb clusters are not required").category).toBeUndefined();
  expect(gig("tidb clusters are not required").skills).toBeUndefined();
  expect(gig("vitess shards are not needed").category).toBeUndefined();
  expect(gig("vitess shards are not needed").skills).toBeUndefined();
  expect(gig("declined the vitess shards").category).toBeUndefined();
  expect(gig("declined the vitess shards").skills).toBeUndefined();
});
