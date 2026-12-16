import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("windicss utilities and stylus stylesheets read as gig skills like react", () => {
  expect(gig("windicss")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("windicss utilities")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("stylus stylesheets")).toMatchObject({ category: "dev_design", skills: ["stylus"] });
  expect(gig("windicss utilities and stylus stylesheets")).toMatchObject({ category: "dev_design", skills: ["windicss", "stylus"] });
  expect(gig("need windicss utilities but python is not required")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("need windicss utilities, python not required")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("need stylus stylesheets, python not required")).toMatchObject({ category: "dev_design", skills: ["stylus"] });
  expect(gig("need windicss utilities, stylus not required")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("need stylus stylesheets, windicss not required")).toMatchObject({ category: "dev_design", skills: ["stylus"] });
  expect(gig("need windicss utilities, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("need stylus stylesheets, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["stylus"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("windicss utilities not required").category).toBeUndefined();
  expect(gig("windicss utilities not required").skills).toBeUndefined();
  expect(gig("declined stylus stylesheets").category).toBeUndefined();
  expect(gig("declined stylus stylesheets").skills).toBeUndefined();
  expect(gig("windicss utilities are not required").category).toBeUndefined();
  expect(gig("windicss utilities are not required").skills).toBeUndefined();
  expect(gig("stylus stylesheets are not needed").category).toBeUndefined();
  expect(gig("stylus stylesheets are not needed").skills).toBeUndefined();
  expect(gig("declined the stylus stylesheets").category).toBeUndefined();
  expect(gig("declined the stylus stylesheets").skills).toBeUndefined();
  expect(gig("windicss utilities declined").category).toBeUndefined();
  expect(gig("windicss utilities declined").skills).toBeUndefined();
  expect(gig("stylus stylesheets rejected").category).toBeUndefined();
  expect(gig("stylus stylesheets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("windicss utilities not necessary").category).toBeUndefined();
  expect(gig("windicss utilities not necessary").skills).toBeUndefined();
  expect(gig("stylus stylesheets are unnecessary").category).toBeUndefined();
  expect(gig("stylus stylesheets are unnecessary").skills).toBeUndefined();
  expect(gig("windicss utilities will not be needed").category).toBeUndefined();
  expect(gig("windicss utilities will not be needed").skills).toBeUndefined();
  expect(gig("stylus stylesheets won't be needed").category).toBeUndefined();
  expect(gig("stylus stylesheets won't be needed").skills).toBeUndefined();
  expect(gig("windicss utilities, not required").category).toBeUndefined();
  expect(gig("windicss utilities, not required").skills).toBeUndefined();
  expect(gig("stylus stylesheets; not needed").category).toBeUndefined();
  expect(gig("stylus stylesheets; not needed").skills).toBeUndefined();
  expect(gig("windicss utilities and stylus stylesheets are not required").category).toBeUndefined();
  expect(gig("windicss utilities and stylus stylesheets are not required").skills).toBeUndefined();
  expect(gig("stylus stylesheets and windicss utilities are not needed").category).toBeUndefined();
  expect(gig("stylus stylesheets and windicss utilities are not needed").skills).toBeUndefined();
  expect(gig("need windicss utilities but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
  expect(gig("need windicss utilities but stylus stylesheets is not required")).toMatchObject({ category: "dev_design", skills: ["windicss"] });
});
