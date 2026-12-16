import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("shopware storefronts and medusajs storefronts read as gig skills like react", () => {
  expect(gig("shopware")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("shopware storefronts")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("medusajs")).toMatchObject({ category: "dev_design", skills: ["medusajs"] });
  expect(gig("shopware storefronts and medusajs storefronts")).toMatchObject({ category: "dev_design", skills: ["shopware", "medusajs"] });
  expect(gig("need shopware storefronts but python is not required")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("need shopware storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("need medusajs storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["medusajs"] });
  expect(gig("need shopware storefronts, medusajs not required")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("need medusajs storefronts, shopware not required")).toMatchObject({ category: "dev_design", skills: ["medusajs"] });
  expect(gig("need shopware storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("need medusajs storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["medusajs"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("shopware storefronts not required").category).toBeUndefined();
  expect(gig("shopware storefronts not required").skills).toBeUndefined();
  expect(gig("declined medusajs storefronts").category).toBeUndefined();
  expect(gig("declined medusajs storefronts").skills).toBeUndefined();
  expect(gig("shopware storefronts are not required").category).toBeUndefined();
  expect(gig("shopware storefronts are not required").skills).toBeUndefined();
  expect(gig("medusajs storefronts are not needed").category).toBeUndefined();
  expect(gig("medusajs storefronts are not needed").skills).toBeUndefined();
  expect(gig("declined the medusajs storefronts").category).toBeUndefined();
  expect(gig("declined the medusajs storefronts").skills).toBeUndefined();
  expect(gig("shopware storefronts declined").category).toBeUndefined();
  expect(gig("shopware storefronts declined").skills).toBeUndefined();
  expect(gig("medusajs storefronts rejected").category).toBeUndefined();
  expect(gig("medusajs storefronts rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("shopware storefronts not necessary").category).toBeUndefined();
  expect(gig("shopware storefronts not necessary").skills).toBeUndefined();
  expect(gig("medusajs storefronts are unnecessary").category).toBeUndefined();
  expect(gig("medusajs storefronts are unnecessary").skills).toBeUndefined();
  expect(gig("shopware storefronts will not be needed").category).toBeUndefined();
  expect(gig("shopware storefronts will not be needed").skills).toBeUndefined();
  expect(gig("medusajs storefronts won't be needed").category).toBeUndefined();
  expect(gig("medusajs storefronts won't be needed").skills).toBeUndefined();
  expect(gig("shopware storefronts, not required").category).toBeUndefined();
  expect(gig("shopware storefronts, not required").skills).toBeUndefined();
  expect(gig("medusajs storefronts; not needed").category).toBeUndefined();
  expect(gig("medusajs storefronts; not needed").skills).toBeUndefined();
  expect(gig("shopware storefronts and medusajs storefronts are not required").category).toBeUndefined();
  expect(gig("shopware storefronts and medusajs storefronts are not required").skills).toBeUndefined();
  expect(gig("medusajs storefronts and shopware storefronts are not needed").category).toBeUndefined();
  expect(gig("medusajs storefronts and shopware storefronts are not needed").skills).toBeUndefined();
  expect(gig("need shopware storefronts but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
  expect(gig("need shopware storefronts but medusajs storefronts is not required")).toMatchObject({ category: "dev_design", skills: ["shopware"] });
});
