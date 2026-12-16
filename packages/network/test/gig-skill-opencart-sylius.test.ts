import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("opencart storefronts and sylius storefronts read as gig skills like react", () => {
  expect(gig("opencart")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("opencart storefronts")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("sylius")).toMatchObject({ category: "dev_design", skills: ["sylius"] });
  expect(gig("opencart storefronts and sylius storefronts")).toMatchObject({ category: "dev_design", skills: ["opencart", "sylius"] });
  expect(gig("need opencart storefronts but python is not required")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("need opencart storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("need sylius storefronts, python not required")).toMatchObject({ category: "dev_design", skills: ["sylius"] });
  expect(gig("need opencart storefronts, sylius not required")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("need sylius storefronts, opencart not required")).toMatchObject({ category: "dev_design", skills: ["sylius"] });
  expect(gig("need opencart storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("need sylius storefronts, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["sylius"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("opencart storefronts not required").category).toBeUndefined();
  expect(gig("opencart storefronts not required").skills).toBeUndefined();
  expect(gig("declined sylius storefronts").category).toBeUndefined();
  expect(gig("declined sylius storefronts").skills).toBeUndefined();
  expect(gig("opencart storefronts are not required").category).toBeUndefined();
  expect(gig("opencart storefronts are not required").skills).toBeUndefined();
  expect(gig("sylius storefronts are not needed").category).toBeUndefined();
  expect(gig("sylius storefronts are not needed").skills).toBeUndefined();
  expect(gig("declined the sylius storefronts").category).toBeUndefined();
  expect(gig("declined the sylius storefronts").skills).toBeUndefined();
  expect(gig("opencart storefronts declined").category).toBeUndefined();
  expect(gig("opencart storefronts declined").skills).toBeUndefined();
  expect(gig("sylius storefronts rejected").category).toBeUndefined();
  expect(gig("sylius storefronts rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("opencart storefronts not necessary").category).toBeUndefined();
  expect(gig("opencart storefronts not necessary").skills).toBeUndefined();
  expect(gig("sylius storefronts are unnecessary").category).toBeUndefined();
  expect(gig("sylius storefronts are unnecessary").skills).toBeUndefined();
  expect(gig("opencart storefronts will not be needed").category).toBeUndefined();
  expect(gig("opencart storefronts will not be needed").skills).toBeUndefined();
  expect(gig("sylius storefronts won't be needed").category).toBeUndefined();
  expect(gig("sylius storefronts won't be needed").skills).toBeUndefined();
  expect(gig("opencart storefronts, not required").category).toBeUndefined();
  expect(gig("opencart storefronts, not required").skills).toBeUndefined();
  expect(gig("sylius storefronts; not needed").category).toBeUndefined();
  expect(gig("sylius storefronts; not needed").skills).toBeUndefined();
  expect(gig("opencart storefronts and sylius storefronts are not required").category).toBeUndefined();
  expect(gig("opencart storefronts and sylius storefronts are not required").skills).toBeUndefined();
  expect(gig("sylius storefronts and opencart storefronts are not needed").category).toBeUndefined();
  expect(gig("sylius storefronts and opencart storefronts are not needed").skills).toBeUndefined();
  expect(gig("need opencart storefronts but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
  expect(gig("need opencart storefronts but sylius storefronts is not required")).toMatchObject({ category: "dev_design", skills: ["opencart"] });
});
