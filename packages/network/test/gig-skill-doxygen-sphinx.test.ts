import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("doxygen docs and sphinx docs read as gig skills like react", () => {
  expect(gig("doxygen")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("doxygen docs")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("sphinx docs")).toMatchObject({ category: "dev_design", skills: ["sphinx"] });
  expect(gig("doxygen docs and sphinx docs")).toMatchObject({ category: "dev_design", skills: ["doxygen", "sphinx"] });
  expect(gig("need doxygen docs but python is not required")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("need doxygen docs, python not required")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("need sphinx docs, python not required")).toMatchObject({ category: "dev_design", skills: ["sphinx"] });
  expect(gig("need doxygen docs, sphinx not required")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("need sphinx docs, doxygen not required")).toMatchObject({ category: "dev_design", skills: ["sphinx"] });
  expect(gig("need doxygen docs, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("need sphinx docs, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["sphinx"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("doxygen docs not required").category).toBeUndefined();
  expect(gig("doxygen docs not required").skills).toBeUndefined();
  expect(gig("declined sphinx docs").category).toBeUndefined();
  expect(gig("declined sphinx docs").skills).toBeUndefined();
  expect(gig("doxygen docs are not required").category).toBeUndefined();
  expect(gig("doxygen docs are not required").skills).toBeUndefined();
  expect(gig("sphinx docs are not needed").category).toBeUndefined();
  expect(gig("sphinx docs are not needed").skills).toBeUndefined();
  expect(gig("declined the sphinx docs").category).toBeUndefined();
  expect(gig("declined the sphinx docs").skills).toBeUndefined();
  expect(gig("doxygen docs declined").category).toBeUndefined();
  expect(gig("doxygen docs declined").skills).toBeUndefined();
  expect(gig("sphinx docs rejected").category).toBeUndefined();
  expect(gig("sphinx docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("doxygen docs not necessary").category).toBeUndefined();
  expect(gig("doxygen docs not necessary").skills).toBeUndefined();
  expect(gig("sphinx docs are unnecessary").category).toBeUndefined();
  expect(gig("sphinx docs are unnecessary").skills).toBeUndefined();
  expect(gig("doxygen docs will not be needed").category).toBeUndefined();
  expect(gig("doxygen docs will not be needed").skills).toBeUndefined();
  expect(gig("sphinx docs won't be needed").category).toBeUndefined();
  expect(gig("sphinx docs won't be needed").skills).toBeUndefined();
  expect(gig("doxygen docs, not required").category).toBeUndefined();
  expect(gig("doxygen docs, not required").skills).toBeUndefined();
  expect(gig("sphinx docs; not needed").category).toBeUndefined();
  expect(gig("sphinx docs; not needed").skills).toBeUndefined();
  expect(gig("doxygen docs and sphinx docs are not required").category).toBeUndefined();
  expect(gig("doxygen docs and sphinx docs are not required").skills).toBeUndefined();
  expect(gig("sphinx docs and doxygen docs are not needed").category).toBeUndefined();
  expect(gig("sphinx docs and doxygen docs are not needed").skills).toBeUndefined();
  expect(gig("need doxygen docs but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
  expect(gig("need doxygen docs but sphinx docs is not required")).toMatchObject({ category: "dev_design", skills: ["doxygen"] });
});
