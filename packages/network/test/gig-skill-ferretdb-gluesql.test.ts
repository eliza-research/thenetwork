import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ferretdb collections and gluesql tables read as gig skills like react", () => {
  expect(gig("ferretdb")).toMatchObject({ category: "dev_design", skills: ["ferretdb"] });
  expect(gig("ferretdb collections")).toMatchObject({ category: "dev_design", skills: ["ferretdb"] });
  expect(gig("gluesql")).toMatchObject({ category: "dev_design", skills: ["gluesql"] });
  expect(gig("ferretdb collections and gluesql tables")).toMatchObject({ category: "dev_design", skills: ["ferretdb", "gluesql"] });
  expect(gig("need ferretdb collections but python is not required")).toMatchObject({ category: "dev_design", skills: ["ferretdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ferretdb collections not required").category).toBeUndefined();
  expect(gig("ferretdb collections not required").skills).toBeUndefined();
  expect(gig("declined gluesql tables").category).toBeUndefined();
  expect(gig("declined gluesql tables").skills).toBeUndefined();
  expect(gig("ferretdb collections are not required").category).toBeUndefined();
  expect(gig("ferretdb collections are not required").skills).toBeUndefined();
  expect(gig("gluesql tables are not needed").category).toBeUndefined();
  expect(gig("gluesql tables are not needed").skills).toBeUndefined();
  expect(gig("declined the gluesql tables").category).toBeUndefined();
  expect(gig("declined the gluesql tables").skills).toBeUndefined();
  expect(gig("ferretdb collections declined").category).toBeUndefined();
  expect(gig("ferretdb collections declined").skills).toBeUndefined();
  expect(gig("gluesql tables rejected").category).toBeUndefined();
  expect(gig("gluesql tables rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
