import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("rolldown bundles and dotcms contentlets read as gig skills like react", () => {
  expect(gig("rolldown")).toMatchObject({ category: "dev_design", skills: ["rolldown"] });
  expect(gig("rolldown bundles")).toMatchObject({ category: "dev_design", skills: ["rolldown"] });
  expect(gig("dotcms")).toMatchObject({ category: "dev_design", skills: ["dotcms"] });
  expect(gig("rolldown bundles and dotcms contentlets")).toMatchObject({ category: "dev_design", skills: ["rolldown", "dotcms"] });
  expect(gig("need rolldown bundles but python is not required")).toMatchObject({ category: "dev_design", skills: ["rolldown"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("rolldown bundles not required").category).toBeUndefined();
  expect(gig("rolldown bundles not required").skills).toBeUndefined();
  expect(gig("declined dotcms contentlets").category).toBeUndefined();
  expect(gig("declined dotcms contentlets").skills).toBeUndefined();
  expect(gig("rolldown bundles are not required").category).toBeUndefined();
  expect(gig("rolldown bundles are not required").skills).toBeUndefined();
  expect(gig("dotcms contentlets are not needed").category).toBeUndefined();
  expect(gig("dotcms contentlets are not needed").skills).toBeUndefined();
  expect(gig("declined the dotcms contentlets").category).toBeUndefined();
  expect(gig("declined the dotcms contentlets").skills).toBeUndefined();
  expect(gig("rolldown bundles declined").category).toBeUndefined();
  expect(gig("rolldown bundles declined").skills).toBeUndefined();
  expect(gig("dotcms contentlets rejected").category).toBeUndefined();
  expect(gig("dotcms contentlets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("rolldown and dotcms are not required").category).toBeUndefined();
  expect(gig("rolldown and dotcms are not required").skills).toBeUndefined();
  expect(gig("dotcms and rolldown are not needed").category).toBeUndefined();
  expect(gig("dotcms and rolldown are not needed").skills).toBeUndefined();
  expect(gig("rolldown bundles and dotcms contentlets are not required").category).toBeUndefined();
  expect(gig("rolldown bundles and dotcms contentlets are not required").skills).toBeUndefined();
  expect(gig("rolldown and dotcms")).toMatchObject({ category: "dev_design", skills: ["rolldown", "dotcms"] });
  expect(gig("rolldown bundles and dotcms contentlets are required")).toMatchObject({ category: "dev_design", skills: ["rolldown", "dotcms"] });
  expect(gig("need rolldown but dotcms is not required")).toMatchObject({ category: "dev_design", skills: ["rolldown"] });
});
