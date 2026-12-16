import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("antora docs and vuepress docs read as gig skills like react", () => {
  expect(gig("antora")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("antora docs")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("vuepress")).toMatchObject({ category: "dev_design", skills: ["vuepress"] });
  expect(gig("antora docs and vuepress docs")).toMatchObject({ category: "dev_design", skills: ["antora", "vuepress"] });
  expect(gig("need antora docs but python is not required")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("need antora docs, python not required")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("need vuepress docs, python not required")).toMatchObject({ category: "dev_design", skills: ["vuepress"] });
  expect(gig("need antora docs, vuepress not required")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("need vuepress docs, antora not required")).toMatchObject({ category: "dev_design", skills: ["vuepress"] });
  expect(gig("need antora docs, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("need vuepress docs, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["vuepress"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("antora docs not required").category).toBeUndefined();
  expect(gig("antora docs not required").skills).toBeUndefined();
  expect(gig("declined vuepress docs").category).toBeUndefined();
  expect(gig("declined vuepress docs").skills).toBeUndefined();
  expect(gig("antora docs are not required").category).toBeUndefined();
  expect(gig("antora docs are not required").skills).toBeUndefined();
  expect(gig("vuepress docs are not needed").category).toBeUndefined();
  expect(gig("vuepress docs are not needed").skills).toBeUndefined();
  expect(gig("declined the vuepress docs").category).toBeUndefined();
  expect(gig("declined the vuepress docs").skills).toBeUndefined();
  expect(gig("antora docs declined").category).toBeUndefined();
  expect(gig("antora docs declined").skills).toBeUndefined();
  expect(gig("vuepress docs rejected").category).toBeUndefined();
  expect(gig("vuepress docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("antora docs not necessary").category).toBeUndefined();
  expect(gig("antora docs not necessary").skills).toBeUndefined();
  expect(gig("vuepress docs are unnecessary").category).toBeUndefined();
  expect(gig("vuepress docs are unnecessary").skills).toBeUndefined();
  expect(gig("antora docs will not be needed").category).toBeUndefined();
  expect(gig("antora docs will not be needed").skills).toBeUndefined();
  expect(gig("vuepress docs won't be needed").category).toBeUndefined();
  expect(gig("vuepress docs won't be needed").skills).toBeUndefined();
  expect(gig("antora docs, not required").category).toBeUndefined();
  expect(gig("antora docs, not required").skills).toBeUndefined();
  expect(gig("vuepress docs; not needed").category).toBeUndefined();
  expect(gig("vuepress docs; not needed").skills).toBeUndefined();
  expect(gig("antora docs and vuepress docs are not required").category).toBeUndefined();
  expect(gig("antora docs and vuepress docs are not required").skills).toBeUndefined();
  expect(gig("vuepress docs and antora docs are not needed").category).toBeUndefined();
  expect(gig("vuepress docs and antora docs are not needed").skills).toBeUndefined();
  expect(gig("need antora docs but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["antora"] });
  expect(gig("need antora docs but vuepress docs is not required")).toMatchObject({ category: "dev_design", skills: ["antora"] });
});
