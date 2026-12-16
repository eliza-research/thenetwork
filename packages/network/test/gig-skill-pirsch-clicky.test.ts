import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("pirsch dashboards and clicky dashboards read as gig skills like react", () => {
  expect(gig("pirsch")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("pirsch dashboards")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("clicky dashboards")).toMatchObject({ category: "dev_design", skills: ["clicky"] });
  expect(gig("pirsch dashboards and clicky dashboards")).toMatchObject({ category: "dev_design", skills: ["pirsch", "clicky"] });
  expect(gig("need pirsch dashboards but python is not required")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("need pirsch dashboards, python not required")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("need clicky dashboards, python not required")).toMatchObject({ category: "dev_design", skills: ["clicky"] });
  expect(gig("need pirsch dashboards, clicky not required")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("need clicky dashboards, pirsch not required")).toMatchObject({ category: "dev_design", skills: ["clicky"] });
  expect(gig("need pirsch dashboards, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("need clicky dashboards, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["clicky"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("pirsch dashboards not required").category).toBeUndefined();
  expect(gig("pirsch dashboards not required").skills).toBeUndefined();
  expect(gig("declined clicky dashboards").category).toBeUndefined();
  expect(gig("declined clicky dashboards").skills).toBeUndefined();
  expect(gig("pirsch dashboards are not required").category).toBeUndefined();
  expect(gig("pirsch dashboards are not required").skills).toBeUndefined();
  expect(gig("clicky dashboards are not needed").category).toBeUndefined();
  expect(gig("clicky dashboards are not needed").skills).toBeUndefined();
  expect(gig("declined the clicky dashboards").category).toBeUndefined();
  expect(gig("declined the clicky dashboards").skills).toBeUndefined();
  expect(gig("pirsch dashboards declined").category).toBeUndefined();
  expect(gig("pirsch dashboards declined").skills).toBeUndefined();
  expect(gig("clicky dashboards rejected").category).toBeUndefined();
  expect(gig("clicky dashboards rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("pirsch dashboards not necessary").category).toBeUndefined();
  expect(gig("pirsch dashboards not necessary").skills).toBeUndefined();
  expect(gig("clicky dashboards are unnecessary").category).toBeUndefined();
  expect(gig("clicky dashboards are unnecessary").skills).toBeUndefined();
  expect(gig("pirsch dashboards will not be needed").category).toBeUndefined();
  expect(gig("pirsch dashboards will not be needed").skills).toBeUndefined();
  expect(gig("clicky dashboards won't be needed").category).toBeUndefined();
  expect(gig("clicky dashboards won't be needed").skills).toBeUndefined();
  expect(gig("pirsch dashboards, not required").category).toBeUndefined();
  expect(gig("pirsch dashboards, not required").skills).toBeUndefined();
  expect(gig("clicky dashboards; not needed").category).toBeUndefined();
  expect(gig("clicky dashboards; not needed").skills).toBeUndefined();
  expect(gig("pirsch dashboards and clicky dashboards are not required").category).toBeUndefined();
  expect(gig("pirsch dashboards and clicky dashboards are not required").skills).toBeUndefined();
  expect(gig("clicky dashboards and pirsch dashboards are not needed").category).toBeUndefined();
  expect(gig("clicky dashboards and pirsch dashboards are not needed").skills).toBeUndefined();
  expect(gig("need pirsch dashboards but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
  expect(gig("need pirsch dashboards but clicky dashboards is not required")).toMatchObject({ category: "dev_design", skills: ["pirsch"] });
});
