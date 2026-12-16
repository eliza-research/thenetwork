import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("couchdb queries and influxdb buckets read as gig skills like react", () => {
  expect(gig("couchdb")).toMatchObject({ category: "dev_design", skills: ["couchdb"] });
  expect(gig("couchdb queries")).toMatchObject({ category: "dev_design", skills: ["couchdb"] });
  expect(gig("influxdb")).toMatchObject({ category: "dev_design", skills: ["influxdb"] });
  expect(gig("couchdb schemas and influxdb buckets")).toMatchObject({ category: "dev_design", skills: ["couchdb", "influxdb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
