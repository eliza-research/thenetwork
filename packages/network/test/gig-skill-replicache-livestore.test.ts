import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("replicache mutations and livestore events read as gig skills like react", () => {
  expect(gig("replicache")).toMatchObject({ category: "dev_design", skills: ["replicache"] });
  expect(gig("replicache mutations")).toMatchObject({ category: "dev_design", skills: ["replicache"] });
  expect(gig("livestore")).toMatchObject({ category: "dev_design", skills: ["livestore"] });
  expect(gig("replicache mutations and livestore events")).toMatchObject({ category: "dev_design", skills: ["replicache", "livestore"] });
  expect(gig("need replicache mutations but python is not required")).toMatchObject({ category: "dev_design", skills: ["replicache"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("replicache mutations not required").category).toBeUndefined();
  expect(gig("replicache mutations not required").skills).toBeUndefined();
  expect(gig("declined livestore events").category).toBeUndefined();
  expect(gig("declined livestore events").skills).toBeUndefined();
  expect(gig("replicache mutations are not required").category).toBeUndefined();
  expect(gig("replicache mutations are not required").skills).toBeUndefined();
  expect(gig("livestore events are not needed").category).toBeUndefined();
  expect(gig("livestore events are not needed").skills).toBeUndefined();
  expect(gig("declined the livestore events").category).toBeUndefined();
  expect(gig("declined the livestore events").skills).toBeUndefined();
  expect(gig("replicache mutations declined").category).toBeUndefined();
  expect(gig("replicache mutations declined").skills).toBeUndefined();
  expect(gig("livestore events rejected").category).toBeUndefined();
  expect(gig("livestore events rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
