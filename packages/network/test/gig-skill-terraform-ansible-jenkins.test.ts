import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("terraform, ansible, and jenkins pipeline read as gig skills like react, without the word developer", () => {
  expect(gig("terraform")).toMatchObject({ category: "dev_design", skills: ["terraform"] });
  expect(gig("ansible")).toMatchObject({ category: "dev_design", skills: ["ansible"] });
  expect(gig("jenkins pipeline")).toMatchObject({ category: "dev_design", skills: ["jenkins"] });
  expect(gig("jenkins pipelines")).toMatchObject({ category: "dev_design", skills: ["jenkins"] });
  expect(gig("jenkins-pipeline")).toMatchObject({ category: "dev_design", skills: ["jenkins"] });
  expect(gig("jenkins-pipelines")).toMatchObject({ category: "dev_design", skills: ["jenkins"] });
  expect(gig("terraform and ansible")).toMatchObject({ category: "dev_design", skills: ["terraform", "ansible"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(gig("mr jenkins for yard work").skills).toBeUndefined();
});
