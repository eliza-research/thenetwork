import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("gcp and github actions read as gig skills like react, without the word developer", () => {
  expect(gig("gcp")).toMatchObject({ category: "dev_design", skills: ["gcp"] });
  expect(gig("google cloud platform")).toMatchObject({ category: "dev_design", skills: ["gcp"] });
  expect(gig("github actions")).toMatchObject({ category: "dev_design", skills: ["github-actions"] });
  expect(gig("github action")).toMatchObject({ category: "dev_design", skills: ["github-actions"] });
  expect(gig("gcp and github actions")).toMatchObject({ category: "dev_design", skills: ["gcp", "github-actions"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
});
