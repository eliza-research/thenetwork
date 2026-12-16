import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("hexo sites and readthedocs docs read as gig skills like react", () => {
  expect(gig("hexo")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("hexo sites")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("readthedocs")).toMatchObject({ category: "dev_design", skills: ["readthedocs"] });
  expect(gig("hexo sites and readthedocs docs")).toMatchObject({ category: "dev_design", skills: ["hexo", "readthedocs"] });
  expect(gig("need hexo sites but python is not required")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("need hexo sites, python not required")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("need readthedocs docs, python not required")).toMatchObject({ category: "dev_design", skills: ["readthedocs"] });
  expect(gig("need hexo sites, readthedocs not required")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("need readthedocs docs, hexo not required")).toMatchObject({ category: "dev_design", skills: ["readthedocs"] });
  expect(gig("need hexo sites, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("need readthedocs docs, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["readthedocs"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("hexo sites not required").category).toBeUndefined();
  expect(gig("hexo sites not required").skills).toBeUndefined();
  expect(gig("declined readthedocs docs").category).toBeUndefined();
  expect(gig("declined readthedocs docs").skills).toBeUndefined();
  expect(gig("hexo sites are not required").category).toBeUndefined();
  expect(gig("hexo sites are not required").skills).toBeUndefined();
  expect(gig("readthedocs docs are not needed").category).toBeUndefined();
  expect(gig("readthedocs docs are not needed").skills).toBeUndefined();
  expect(gig("declined the readthedocs docs").category).toBeUndefined();
  expect(gig("declined the readthedocs docs").skills).toBeUndefined();
  expect(gig("hexo sites declined").category).toBeUndefined();
  expect(gig("hexo sites declined").skills).toBeUndefined();
  expect(gig("readthedocs docs rejected").category).toBeUndefined();
  expect(gig("readthedocs docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("hexo sites not necessary").category).toBeUndefined();
  expect(gig("hexo sites not necessary").skills).toBeUndefined();
  expect(gig("readthedocs docs are unnecessary").category).toBeUndefined();
  expect(gig("readthedocs docs are unnecessary").skills).toBeUndefined();
  expect(gig("hexo sites will not be needed").category).toBeUndefined();
  expect(gig("hexo sites will not be needed").skills).toBeUndefined();
  expect(gig("readthedocs docs won't be needed").category).toBeUndefined();
  expect(gig("readthedocs docs won't be needed").skills).toBeUndefined();
  expect(gig("hexo sites, not required").category).toBeUndefined();
  expect(gig("hexo sites, not required").skills).toBeUndefined();
  expect(gig("readthedocs docs; not needed").category).toBeUndefined();
  expect(gig("readthedocs docs; not needed").skills).toBeUndefined();
  expect(gig("hexo sites and readthedocs docs are not required").category).toBeUndefined();
  expect(gig("hexo sites and readthedocs docs are not required").skills).toBeUndefined();
  expect(gig("readthedocs docs and hexo sites are not needed").category).toBeUndefined();
  expect(gig("readthedocs docs and hexo sites are not needed").skills).toBeUndefined();
  expect(gig("need hexo sites but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
  expect(gig("need hexo sites but readthedocs docs is not required")).toMatchObject({ category: "dev_design", skills: ["hexo"] });
});
