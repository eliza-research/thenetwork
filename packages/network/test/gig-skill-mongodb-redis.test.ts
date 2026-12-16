import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("mongodb and redis read as gig skills like python, without the word developer", () => {
  expect(gig("mongodb")).toMatchObject({ category: "dev_design", skills: ["mongodb"] });
  expect(gig("redis")).toMatchObject({ category: "dev_design", skills: ["redis"] });
  expect(gig("mongodb and redis").skills).toEqual(["mongodb", "redis"]);
});

test("existing gig skills are unchanged", () => {
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(gig("react developer").skills).toEqual(["react"]);
});
