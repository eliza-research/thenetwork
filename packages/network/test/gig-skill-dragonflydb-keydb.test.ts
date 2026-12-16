import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("dragonflydb databases and keydb databases read as gig skills like react", () => {
  expect(gig("dragonflydb")).toMatchObject({ category: "dev_design", skills: ["dragonflydb"] });
  expect(gig("dragonflydb databases")).toMatchObject({ category: "dev_design", skills: ["dragonflydb"] });
  expect(gig("keydb")).toMatchObject({ category: "dev_design", skills: ["keydb"] });
  expect(gig("dragonflydb databases and keydb databases")).toMatchObject({ category: "dev_design", skills: ["dragonflydb", "keydb"] });
  expect(gig("need dragonflydb databases but python is not required")).toMatchObject({ category: "dev_design", skills: ["dragonflydb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("dragonflydb databases not required").category).toBeUndefined();
  expect(gig("dragonflydb databases not required").skills).toBeUndefined();
  expect(gig("declined keydb databases").category).toBeUndefined();
  expect(gig("declined keydb databases").skills).toBeUndefined();
  expect(gig("dragonflydb databases are not required").category).toBeUndefined();
  expect(gig("dragonflydb databases are not required").skills).toBeUndefined();
  expect(gig("keydb databases are not needed").category).toBeUndefined();
  expect(gig("keydb databases are not needed").skills).toBeUndefined();
  expect(gig("declined the keydb databases").category).toBeUndefined();
  expect(gig("declined the keydb databases").skills).toBeUndefined();
  expect(gig("dragonflydb databases declined").category).toBeUndefined();
  expect(gig("dragonflydb databases declined").skills).toBeUndefined();
  expect(gig("keydb databases rejected").category).toBeUndefined();
  expect(gig("keydb databases rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("dragonflydb databases not necessary").category).toBeUndefined();
  expect(gig("dragonflydb databases not necessary").skills).toBeUndefined();
  expect(gig("keydb databases are unnecessary").category).toBeUndefined();
  expect(gig("keydb databases are unnecessary").skills).toBeUndefined();
  expect(gig("dragonflydb databases will not be needed").category).toBeUndefined();
  expect(gig("dragonflydb databases will not be needed").skills).toBeUndefined();
  expect(gig("keydb databases won't be needed").category).toBeUndefined();
  expect(gig("keydb databases won't be needed").skills).toBeUndefined();
  expect(gig("dragonflydb databases, not required").category).toBeUndefined();
  expect(gig("dragonflydb databases, not required").skills).toBeUndefined();
  expect(gig("keydb databases; not needed").category).toBeUndefined();
  expect(gig("keydb databases; not needed").skills).toBeUndefined();
  expect(gig("dragonflydb databases and keydb databases are not required").category).toBeUndefined();
  expect(gig("dragonflydb databases and keydb databases are not required").skills).toBeUndefined();
  expect(gig("keydb databases and dragonflydb databases are not needed").category).toBeUndefined();
  expect(gig("keydb databases and dragonflydb databases are not needed").skills).toBeUndefined();
  expect(gig("need dragonflydb databases but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["dragonflydb"] });
  expect(gig("need dragonflydb databases but keydb databases is not required")).toMatchObject({ category: "dev_design", skills: ["dragonflydb"] });
});
