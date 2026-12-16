import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("pulumi stacks and vagrant configs read as gig skills like react", () => {
  expect(gig("pulumi")).toMatchObject({ category: "dev_design", skills: ["pulumi"] });
  expect(gig("pulumi stacks")).toMatchObject({ category: "dev_design", skills: ["pulumi"] });
  expect(gig("vagrant configs")).toMatchObject({ category: "dev_design", skills: ["vagrant"] });
  expect(gig("pulumi programs and vagrant boxes")).toMatchObject({ category: "dev_design", skills: ["pulumi", "vagrant"] });
  expect(gig("vagrant box")).toMatchObject({ category: "dev_design", skills: ["vagrant"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("vagrant").skills).toBeUndefined();
});
