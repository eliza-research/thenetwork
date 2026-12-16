import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("janusgraph queries and orientdb schemas read as gig skills like react", () => {
  expect(gig("janusgraph")).toMatchObject({ category: "dev_design", skills: ["janusgraph"] });
  expect(gig("janusgraph queries")).toMatchObject({ category: "dev_design", skills: ["janusgraph"] });
  expect(gig("orientdb")).toMatchObject({ category: "dev_design", skills: ["orientdb"] });
  expect(gig("janusgraph clusters and orientdb schemas")).toMatchObject({ category: "dev_design", skills: ["janusgraph", "orientdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("janusgraph queries not required").category).toBeUndefined();
  expect(gig("janusgraph queries not required").skills).toBeUndefined();
  expect(gig("declined orientdb schemas").category).toBeUndefined();
  expect(gig("declined orientdb schemas").skills).toBeUndefined();
});
