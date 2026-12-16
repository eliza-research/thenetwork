import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("oscommerce storefronts and nopcommerce storefronts read as gig skills like react", () => {
  expect(gig("oscommerce")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("oscommerce storefronts")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("nopcommerce")).toMatchObject({ category: "dev_design", skills: ["nopcommerce"] });
  expect(gig("oscommerce storefronts and nopcommerce storefronts")).toMatchObject({ category: "dev_design", skills: ["oscommerce", "nopcommerce"] });
  expect(gig("need oscommerce storefronts but python is not required")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("need oscommerce storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("need nopcommerce storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["nopcommerce"] });
  expect(gig("need oscommerce storefronts, nopcommerce not required")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("need nopcommerce storefronts, oscommerce not required")).toMatchObject({ category: "dev_design", skills: ["nopcommerce"] });
  expect(gig("need oscommerce storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("need nopcommerce storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["nopcommerce"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("oscommerce storefronts not required").category).toBeUndefined();
  expect(gig("oscommerce storefronts not required").skills).toBeUndefined();
  expect(gig("declined nopcommerce storefronts").category).toBeUndefined();
  expect(gig("declined nopcommerce storefronts").skills).toBeUndefined();
  expect(gig("oscommerce storefronts are not required").category).toBeUndefined();
  expect(gig("oscommerce storefronts are not required").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts are not needed").category).toBeUndefined();
  expect(gig("nopcommerce storefronts are not needed").skills).toBeUndefined();
  expect(gig("declined the nopcommerce storefronts").category).toBeUndefined();
  expect(gig("declined the nopcommerce storefronts").skills).toBeUndefined();
  expect(gig("oscommerce storefronts declined").category).toBeUndefined();
  expect(gig("oscommerce storefronts declined").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts rejected").category).toBeUndefined();
  expect(gig("nopcommerce storefronts rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("oscommerce storefronts not necessary").category).toBeUndefined();
  expect(gig("oscommerce storefronts not necessary").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts are unnecessary").category).toBeUndefined();
  expect(gig("nopcommerce storefronts are unnecessary").skills).toBeUndefined();
  expect(gig("oscommerce storefronts will not be needed").category).toBeUndefined();
  expect(gig("oscommerce storefronts will not be needed").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts won't be needed").category).toBeUndefined();
  expect(gig("nopcommerce storefronts won't be needed").skills).toBeUndefined();
  expect(gig("oscommerce storefronts, not required").category).toBeUndefined();
  expect(gig("oscommerce storefronts, not required").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts; not needed").category).toBeUndefined();
  expect(gig("nopcommerce storefronts; not needed").skills).toBeUndefined();
  expect(gig("oscommerce storefronts and nopcommerce storefronts are not required").category).toBeUndefined();
  expect(gig("oscommerce storefronts and nopcommerce storefronts are not required").skills).toBeUndefined();
  expect(gig("nopcommerce storefronts and oscommerce storefronts are not needed").category).toBeUndefined();
  expect(gig("nopcommerce storefronts and oscommerce storefronts are not needed").skills).toBeUndefined();
  expect(gig("need oscommerce storefronts but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
  expect(gig("need oscommerce storefronts but nopcommerce storefronts is not required")).toMatchObject({ category: "dev_design", skills: ["oscommerce"] });
});
