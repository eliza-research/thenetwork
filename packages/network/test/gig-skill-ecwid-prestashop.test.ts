import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ecwid storefronts and prestashop storefronts read as gig skills like react", () => {
  expect(gig("ecwid")).toMatchObject({ category: "dev_design", skills: ["ecwid"] });
  expect(gig("ecwid storefronts")).toMatchObject({ category: "dev_design", skills: ["ecwid"] });
  expect(gig("prestashop")).toMatchObject({ category: "dev_design", skills: ["prestashop"] });
  expect(gig("ecwid storefronts and prestashop storefronts")).toMatchObject({ category: "dev_design", skills: ["ecwid", "prestashop"] });
  expect(gig("need ecwid storefronts but python is not required")).toMatchObject({ category: "dev_design", skills: ["ecwid"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ecwid storefronts not required").category).toBeUndefined();
  expect(gig("ecwid storefronts not required").skills).toBeUndefined();
  expect(gig("declined prestashop storefronts").category).toBeUndefined();
  expect(gig("declined prestashop storefronts").skills).toBeUndefined();
  expect(gig("ecwid storefronts are not required").category).toBeUndefined();
  expect(gig("ecwid storefronts are not required").skills).toBeUndefined();
  expect(gig("prestashop storefronts are not needed").category).toBeUndefined();
  expect(gig("prestashop storefronts are not needed").skills).toBeUndefined();
  expect(gig("declined the prestashop storefronts").category).toBeUndefined();
  expect(gig("declined the prestashop storefronts").skills).toBeUndefined();
  expect(gig("ecwid storefronts declined").category).toBeUndefined();
  expect(gig("ecwid storefronts declined").skills).toBeUndefined();
  expect(gig("prestashop storefronts rejected").category).toBeUndefined();
  expect(gig("prestashop storefronts rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ecwid storefronts not necessary").category).toBeUndefined();
  expect(gig("ecwid storefronts not necessary").skills).toBeUndefined();
  expect(gig("prestashop storefronts are unnecessary").category).toBeUndefined();
  expect(gig("prestashop storefronts are unnecessary").skills).toBeUndefined();
  expect(gig("ecwid storefronts will not be needed").category).toBeUndefined();
  expect(gig("ecwid storefronts will not be needed").skills).toBeUndefined();
  expect(gig("prestashop storefronts won't be needed").category).toBeUndefined();
  expect(gig("prestashop storefronts won't be needed").skills).toBeUndefined();
  expect(gig("ecwid storefronts, not required").category).toBeUndefined();
  expect(gig("ecwid storefronts, not required").skills).toBeUndefined();
  expect(gig("prestashop storefronts; not needed").category).toBeUndefined();
  expect(gig("prestashop storefronts; not needed").skills).toBeUndefined();
  expect(gig("ecwid storefronts and prestashop storefronts are not required").category).toBeUndefined();
  expect(gig("ecwid storefronts and prestashop storefronts are not required").skills).toBeUndefined();
  expect(gig("prestashop storefronts and ecwid storefronts are not needed").category).toBeUndefined();
  expect(gig("prestashop storefronts and ecwid storefronts are not needed").skills).toBeUndefined();
  expect(gig("need ecwid storefronts but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["ecwid"] });
  expect(gig("need ecwid storefronts but prestashop storefronts is not required")).toMatchObject({ category: "dev_design", skills: ["ecwid"] });
});
