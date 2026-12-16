import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("readmeio docs and asciidoctor docs read as gig skills like react", () => {
  expect(gig("readmeio")).toMatchObject({ category: "dev_design", skills: ["readmeio"] });
  expect(gig("readmeio docs")).toMatchObject({ category: "dev_design", skills: ["readmeio"] });
  expect(gig("asciidoctor")).toMatchObject({ category: "dev_design", skills: ["asciidoctor"] });
  expect(gig("readmeio docs and asciidoctor docs")).toMatchObject({ category: "dev_design", skills: ["readmeio", "asciidoctor"] });
  expect(gig("need readmeio docs but python is not required")).toMatchObject({ category: "dev_design", skills: ["readmeio"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("readmeio docs not required").category).toBeUndefined();
  expect(gig("readmeio docs not required").skills).toBeUndefined();
  expect(gig("declined asciidoctor docs").category).toBeUndefined();
  expect(gig("declined asciidoctor docs").skills).toBeUndefined();
  expect(gig("readmeio docs are not required").category).toBeUndefined();
  expect(gig("readmeio docs are not required").skills).toBeUndefined();
  expect(gig("asciidoctor docs are not needed").category).toBeUndefined();
  expect(gig("asciidoctor docs are not needed").skills).toBeUndefined();
  expect(gig("declined the asciidoctor docs").category).toBeUndefined();
  expect(gig("declined the asciidoctor docs").skills).toBeUndefined();
  expect(gig("readmeio docs declined").category).toBeUndefined();
  expect(gig("readmeio docs declined").skills).toBeUndefined();
  expect(gig("asciidoctor docs rejected").category).toBeUndefined();
  expect(gig("asciidoctor docs rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("readmeio docs not necessary").category).toBeUndefined();
  expect(gig("readmeio docs not necessary").skills).toBeUndefined();
  expect(gig("asciidoctor docs are unnecessary").category).toBeUndefined();
  expect(gig("asciidoctor docs are unnecessary").skills).toBeUndefined();
  expect(gig("readmeio docs will not be needed").category).toBeUndefined();
  expect(gig("readmeio docs will not be needed").skills).toBeUndefined();
  expect(gig("asciidoctor docs won't be needed").category).toBeUndefined();
  expect(gig("asciidoctor docs won't be needed").skills).toBeUndefined();
  expect(gig("readmeio docs, not required").category).toBeUndefined();
  expect(gig("readmeio docs, not required").skills).toBeUndefined();
  expect(gig("asciidoctor docs; not needed").category).toBeUndefined();
  expect(gig("asciidoctor docs; not needed").skills).toBeUndefined();
  expect(gig("readmeio docs and asciidoctor docs are not required").category).toBeUndefined();
  expect(gig("readmeio docs and asciidoctor docs are not required").skills).toBeUndefined();
  expect(gig("asciidoctor docs and readmeio docs are not needed").category).toBeUndefined();
  expect(gig("asciidoctor docs and readmeio docs are not needed").skills).toBeUndefined();
  expect(gig("need readmeio docs but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["readmeio"] });
  expect(gig("need readmeio docs but asciidoctor docs is not required")).toMatchObject({ category: "dev_design", skills: ["readmeio"] });
});
