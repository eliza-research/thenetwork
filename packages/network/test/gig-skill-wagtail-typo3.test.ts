import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("wagtail pages and typo3 pages read as gig skills like react", () => {
  expect(gig("wagtail pages")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("wagtail pages")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("typo3")).toMatchObject({ category: "dev_design", skills: ["typo3"] });
  expect(gig("wagtail pages and typo3 pages")).toMatchObject({ category: "dev_design", skills: ["wagtail", "typo3"] });
  expect(gig("need wagtail pages but python is not required")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("need wagtail pages, python not required")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("need typo3 pages, python not required")).toMatchObject({ category: "dev_design", skills: ["typo3"] });
  expect(gig("need wagtail pages, typo3 not required")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("need typo3 pages, wagtail not required")).toMatchObject({ category: "dev_design", skills: ["typo3"] });
  expect(gig("need wagtail pages, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("need typo3 pages, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["typo3"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("wagtail pages not required").category).toBeUndefined();
  expect(gig("wagtail pages not required").skills).toBeUndefined();
  expect(gig("declined typo3 pages").category).toBeUndefined();
  expect(gig("declined typo3 pages").skills).toBeUndefined();
  expect(gig("wagtail pages are not required").category).toBeUndefined();
  expect(gig("wagtail pages are not required").skills).toBeUndefined();
  expect(gig("typo3 pages are not needed").category).toBeUndefined();
  expect(gig("typo3 pages are not needed").skills).toBeUndefined();
  expect(gig("declined the typo3 pages").category).toBeUndefined();
  expect(gig("declined the typo3 pages").skills).toBeUndefined();
  expect(gig("wagtail pages declined").category).toBeUndefined();
  expect(gig("wagtail pages declined").skills).toBeUndefined();
  expect(gig("typo3 pages rejected").category).toBeUndefined();
  expect(gig("typo3 pages rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("wagtail pages not necessary").category).toBeUndefined();
  expect(gig("wagtail pages not necessary").skills).toBeUndefined();
  expect(gig("typo3 pages are unnecessary").category).toBeUndefined();
  expect(gig("typo3 pages are unnecessary").skills).toBeUndefined();
  expect(gig("wagtail pages will not be needed").category).toBeUndefined();
  expect(gig("wagtail pages will not be needed").skills).toBeUndefined();
  expect(gig("typo3 pages won't be needed").category).toBeUndefined();
  expect(gig("typo3 pages won't be needed").skills).toBeUndefined();
  expect(gig("wagtail pages, not required").category).toBeUndefined();
  expect(gig("wagtail pages, not required").skills).toBeUndefined();
  expect(gig("typo3 pages; not needed").category).toBeUndefined();
  expect(gig("typo3 pages; not needed").skills).toBeUndefined();
  expect(gig("wagtail pages and typo3 pages are not required").category).toBeUndefined();
  expect(gig("wagtail pages and typo3 pages are not required").skills).toBeUndefined();
  expect(gig("typo3 pages and wagtail pages are not needed").category).toBeUndefined();
  expect(gig("typo3 pages and wagtail pages are not needed").skills).toBeUndefined();
  expect(gig("need wagtail pages but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
  expect(gig("need wagtail pages but typo3 pages is not required")).toMatchObject({ category: "dev_design", skills: ["wagtail"] });
});
