import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("storyblok stories and payloadcms collections read as gig skills like react", () => {
  expect(gig("storyblok")).toMatchObject({ category: "dev_design", skills: ["storyblok"] });
  expect(gig("storyblok stories")).toMatchObject({ category: "dev_design", skills: ["storyblok"] });
  expect(gig("payloadcms")).toMatchObject({ category: "dev_design", skills: ["payloadcms"] });
  expect(gig("storyblok stories and payloadcms collections")).toMatchObject({ category: "dev_design", skills: ["storyblok", "payloadcms"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("storyblok stories not required").category).toBeUndefined();
  expect(gig("storyblok stories not required").skills).toBeUndefined();
  expect(gig("declined payloadcms collections").category).toBeUndefined();
  expect(gig("declined payloadcms collections").skills).toBeUndefined();
  expect(gig("storyblok stories are not required").category).toBeUndefined();
  expect(gig("storyblok stories are not required").skills).toBeUndefined();
  expect(gig("payloadcms collections are not needed").category).toBeUndefined();
  expect(gig("payloadcms collections are not needed").skills).toBeUndefined();
  expect(gig("declined the payloadcms collections").category).toBeUndefined();
  expect(gig("declined the payloadcms collections").skills).toBeUndefined();
});
