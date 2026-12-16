import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("nextra docs and mkdocs docs read as gig skills like react", () => {
  expect(gig("nextra")).toMatchObject({ category: "dev_design", skills: ["nextra"] });
  expect(gig("nextra docs")).toMatchObject({ category: "dev_design", skills: ["nextra"] });
  expect(gig("mkdocs")).toMatchObject({ category: "dev_design", skills: ["mkdocs"] });
  expect(gig("nextra docs and mkdocs docs")).toMatchObject({ category: "dev_design", skills: ["nextra", "mkdocs"] });
  expect(gig("need nextra docs but python is not required")).toMatchObject({ category: "dev_design", skills: ["nextra"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("nextra docs not required").category).toBeUndefined();
  expect(gig("nextra docs not required").skills).toBeUndefined();
  expect(gig("declined mkdocs docs").category).toBeUndefined();
  expect(gig("declined mkdocs docs").skills).toBeUndefined();
  expect(gig("nextra docs are not required").category).toBeUndefined();
  expect(gig("nextra docs are not required").skills).toBeUndefined();
  expect(gig("mkdocs docs are not needed").category).toBeUndefined();
  expect(gig("mkdocs docs are not needed").skills).toBeUndefined();
  expect(gig("declined the mkdocs docs").category).toBeUndefined();
  expect(gig("declined the mkdocs docs").skills).toBeUndefined();
  expect(gig("nextra docs declined").category).toBeUndefined();
  expect(gig("nextra docs declined").skills).toBeUndefined();
  expect(gig("mkdocs docs rejected").category).toBeUndefined();
  expect(gig("mkdocs docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
