import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("docusaurus docs and vitepress docs read as gig skills like react", () => {
  expect(gig("docusaurus")).toMatchObject({ category: "dev_design", skills: ["docusaurus"] });
  expect(gig("docusaurus docs")).toMatchObject({ category: "dev_design", skills: ["docusaurus"] });
  expect(gig("vitepress")).toMatchObject({ category: "dev_design", skills: ["vitepress"] });
  expect(gig("docusaurus docs and vitepress docs")).toMatchObject({ category: "dev_design", skills: ["docusaurus", "vitepress"] });
  expect(gig("need docusaurus docs but python is not required")).toMatchObject({ category: "dev_design", skills: ["docusaurus"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("docusaurus docs not required").category).toBeUndefined();
  expect(gig("docusaurus docs not required").skills).toBeUndefined();
  expect(gig("declined vitepress docs").category).toBeUndefined();
  expect(gig("declined vitepress docs").skills).toBeUndefined();
  expect(gig("docusaurus docs are not required").category).toBeUndefined();
  expect(gig("docusaurus docs are not required").skills).toBeUndefined();
  expect(gig("vitepress docs are not needed").category).toBeUndefined();
  expect(gig("vitepress docs are not needed").skills).toBeUndefined();
  expect(gig("declined the vitepress docs").category).toBeUndefined();
  expect(gig("declined the vitepress docs").skills).toBeUndefined();
  expect(gig("docusaurus docs declined").category).toBeUndefined();
  expect(gig("docusaurus docs declined").skills).toBeUndefined();
  expect(gig("vitepress docs rejected").category).toBeUndefined();
  expect(gig("vitepress docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
