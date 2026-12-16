import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("jest tests and parcel builds read as gig skills like react", () => {
  expect(gig("jest testing")).toMatchObject({ category: "dev_design", skills: ["jest_testing"] });
  expect(gig("jest tests")).toMatchObject({ category: "dev_design", skills: ["jest_testing"] });
  expect(gig("jest unit tests")).toMatchObject({ category: "dev_design", skills: ["jest_testing"] });
  expect(gig("jest-testing")).toMatchObject({ category: "dev_design", skills: ["jest_testing"] });
  expect(gig("parcel bundler")).toMatchObject({ category: "dev_design", skills: ["parcel_bundler"] });
  expect(gig("parcel bundling")).toMatchObject({ category: "dev_design", skills: ["parcel_bundler"] });
  expect(gig("jest tests and parcel bundles")).toMatchObject({ category: "dev_design", skills: ["jest_testing", "parcel_bundler"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("jest").skills).toBeUndefined();
  expect(gig("parcel").skills).toBeUndefined();
});
