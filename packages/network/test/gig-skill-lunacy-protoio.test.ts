import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("lunacy prototypes and protoio prototypes read as gig skills like react", () => {
  expect(gig("lunacy")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("lunacy prototypes")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("protoio")).toMatchObject({ category: "dev_design", skills: ["protoio"] });
  expect(gig("lunacy prototypes and protoio prototypes")).toMatchObject({ category: "dev_design", skills: ["lunacy", "protoio"] });
  expect(gig("need lunacy prototypes but python is not required")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("need lunacy prototypes, python not required")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("need protoio prototypes, python not required")).toMatchObject({ category: "dev_design", skills: ["protoio"] });
  expect(gig("need lunacy prototypes, protoio not required")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("need protoio prototypes, lunacy not required")).toMatchObject({ category: "dev_design", skills: ["protoio"] });
  expect(gig("need lunacy prototypes, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("need protoio prototypes, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["protoio"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lunacy prototypes not required").category).toBeUndefined();
  expect(gig("lunacy prototypes not required").skills).toBeUndefined();
  expect(gig("declined protoio prototypes").category).toBeUndefined();
  expect(gig("declined protoio prototypes").skills).toBeUndefined();
  expect(gig("lunacy prototypes are not required").category).toBeUndefined();
  expect(gig("lunacy prototypes are not required").skills).toBeUndefined();
  expect(gig("protoio prototypes are not needed").category).toBeUndefined();
  expect(gig("protoio prototypes are not needed").skills).toBeUndefined();
  expect(gig("declined the protoio prototypes").category).toBeUndefined();
  expect(gig("declined the protoio prototypes").skills).toBeUndefined();
  expect(gig("lunacy prototypes declined").category).toBeUndefined();
  expect(gig("lunacy prototypes declined").skills).toBeUndefined();
  expect(gig("protoio prototypes rejected").category).toBeUndefined();
  expect(gig("protoio prototypes rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lunacy prototypes not necessary").category).toBeUndefined();
  expect(gig("lunacy prototypes not necessary").skills).toBeUndefined();
  expect(gig("protoio prototypes are unnecessary").category).toBeUndefined();
  expect(gig("protoio prototypes are unnecessary").skills).toBeUndefined();
  expect(gig("lunacy prototypes will not be needed").category).toBeUndefined();
  expect(gig("lunacy prototypes will not be needed").skills).toBeUndefined();
  expect(gig("protoio prototypes won't be needed").category).toBeUndefined();
  expect(gig("protoio prototypes won't be needed").skills).toBeUndefined();
  expect(gig("lunacy prototypes, not required").category).toBeUndefined();
  expect(gig("lunacy prototypes, not required").skills).toBeUndefined();
  expect(gig("protoio prototypes; not needed").category).toBeUndefined();
  expect(gig("protoio prototypes; not needed").skills).toBeUndefined();
  expect(gig("lunacy prototypes and protoio prototypes are not required").category).toBeUndefined();
  expect(gig("lunacy prototypes and protoio prototypes are not required").skills).toBeUndefined();
  expect(gig("protoio prototypes and lunacy prototypes are not needed").category).toBeUndefined();
  expect(gig("protoio prototypes and lunacy prototypes are not needed").skills).toBeUndefined();
  expect(gig("need lunacy prototypes but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
  expect(gig("need lunacy prototypes but protoio prototypes is not required")).toMatchObject({ category: "dev_design", skills: ["lunacy"] });
});
