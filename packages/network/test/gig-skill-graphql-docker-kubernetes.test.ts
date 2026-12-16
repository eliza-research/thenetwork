import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("graphql, docker, and kubernetes read as gig skills like react, without the word developer", () => {
  expect(gig("graphql")).toMatchObject({ category: "dev_design", skills: ["graphql"] });
  expect(gig("docker")).toMatchObject({ category: "dev_design", skills: ["docker"] });
  expect(gig("kubernetes")).toMatchObject({ category: "dev_design", skills: ["kubernetes"] });
  expect(gig("graphql and docker").skills).toEqual(["graphql", "docker"]);
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, glowing embers").skills).toEqual(["photography"]);
});
