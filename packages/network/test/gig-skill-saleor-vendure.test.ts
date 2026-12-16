import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("saleor storefronts and vendure channels read as gig skills like react", () => {
  expect(gig("saleor")).toMatchObject({ category: "dev_design", skills: ["saleor"] });
  expect(gig("saleor storefronts")).toMatchObject({ category: "dev_design", skills: ["saleor"] });
  expect(gig("vendure")).toMatchObject({ category: "dev_design", skills: ["vendure"] });
  expect(gig("saleor storefronts and vendure channels")).toMatchObject({ category: "dev_design", skills: ["saleor", "vendure"] });
  expect(gig("need saleor storefronts but python is not required")).toMatchObject({ category: "dev_design", skills: ["saleor"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("saleor storefronts not required").category).toBeUndefined();
  expect(gig("saleor storefronts not required").skills).toBeUndefined();
  expect(gig("declined vendure channels").category).toBeUndefined();
  expect(gig("declined vendure channels").skills).toBeUndefined();
  expect(gig("saleor storefronts are not required").category).toBeUndefined();
  expect(gig("saleor storefronts are not required").skills).toBeUndefined();
  expect(gig("vendure channels are not needed").category).toBeUndefined();
  expect(gig("vendure channels are not needed").skills).toBeUndefined();
  expect(gig("declined the vendure channels").category).toBeUndefined();
  expect(gig("declined the vendure channels").skills).toBeUndefined();
  expect(gig("saleor storefronts declined").category).toBeUndefined();
  expect(gig("saleor storefronts declined").skills).toBeUndefined();
  expect(gig("vendure channels rejected").category).toBeUndefined();
  expect(gig("vendure channels rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
