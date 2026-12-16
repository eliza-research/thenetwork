import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("flinto prototypes and marvelapp prototypes read as gig skills like react", () => {
  expect(gig("flinto")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("flinto prototypes")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("marvelapp")).toMatchObject({ category: "dev_design", skills: ["marvelapp"] });
  expect(gig("flinto prototypes and marvelapp prototypes")).toMatchObject({ category: "dev_design", skills: ["flinto", "marvelapp"] });
  expect(gig("need flinto prototypes but python is not required")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("need flinto prototypes, python not required")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("need marvelapp prototypes, python not required")).toMatchObject({ category: "dev_design", skills: ["marvelapp"] });
  expect(gig("need flinto prototypes, marvelapp not required")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("need marvelapp prototypes, flinto not required")).toMatchObject({ category: "dev_design", skills: ["marvelapp"] });
  expect(gig("need flinto prototypes, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("need marvelapp prototypes, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["marvelapp"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("flinto prototypes not required").category).toBeUndefined();
  expect(gig("flinto prototypes not required").skills).toBeUndefined();
  expect(gig("declined marvelapp prototypes").category).toBeUndefined();
  expect(gig("declined marvelapp prototypes").skills).toBeUndefined();
  expect(gig("flinto prototypes are not required").category).toBeUndefined();
  expect(gig("flinto prototypes are not required").skills).toBeUndefined();
  expect(gig("marvelapp prototypes are not needed").category).toBeUndefined();
  expect(gig("marvelapp prototypes are not needed").skills).toBeUndefined();
  expect(gig("declined the marvelapp prototypes").category).toBeUndefined();
  expect(gig("declined the marvelapp prototypes").skills).toBeUndefined();
  expect(gig("flinto prototypes declined").category).toBeUndefined();
  expect(gig("flinto prototypes declined").skills).toBeUndefined();
  expect(gig("marvelapp prototypes rejected").category).toBeUndefined();
  expect(gig("marvelapp prototypes rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("flinto prototypes not necessary").category).toBeUndefined();
  expect(gig("flinto prototypes not necessary").skills).toBeUndefined();
  expect(gig("marvelapp prototypes are unnecessary").category).toBeUndefined();
  expect(gig("marvelapp prototypes are unnecessary").skills).toBeUndefined();
  expect(gig("flinto prototypes will not be needed").category).toBeUndefined();
  expect(gig("flinto prototypes will not be needed").skills).toBeUndefined();
  expect(gig("marvelapp prototypes won't be needed").category).toBeUndefined();
  expect(gig("marvelapp prototypes won't be needed").skills).toBeUndefined();
  expect(gig("flinto prototypes, not required").category).toBeUndefined();
  expect(gig("flinto prototypes, not required").skills).toBeUndefined();
  expect(gig("marvelapp prototypes; not needed").category).toBeUndefined();
  expect(gig("marvelapp prototypes; not needed").skills).toBeUndefined();
  expect(gig("flinto prototypes and marvelapp prototypes are not required").category).toBeUndefined();
  expect(gig("flinto prototypes and marvelapp prototypes are not required").skills).toBeUndefined();
  expect(gig("marvelapp prototypes and flinto prototypes are not needed").category).toBeUndefined();
  expect(gig("marvelapp prototypes and flinto prototypes are not needed").skills).toBeUndefined();
  expect(gig("need flinto prototypes but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
  expect(gig("need flinto prototypes but marvelapp prototypes is not required")).toMatchObject({ category: "dev_design", skills: ["flinto"] });
});
