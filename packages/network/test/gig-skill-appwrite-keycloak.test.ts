import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("appwrite databases and keycloak realms read as gig skills like react", () => {
  expect(gig("appwrite")).toMatchObject({ category: "dev_design", skills: ["appwrite"] });
  expect(gig("appwrite databases")).toMatchObject({ category: "dev_design", skills: ["appwrite"] });
  expect(gig("keycloak")).toMatchObject({ category: "dev_design", skills: ["keycloak"] });
  expect(gig("appwrite functions and keycloak realms")).toMatchObject({ category: "dev_design", skills: ["appwrite", "keycloak"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("appwrite databases not required").category).toBeUndefined();
  expect(gig("appwrite databases not required").skills).toBeUndefined();
  expect(gig("rejected keycloak realms").category).toBeUndefined();
  expect(gig("rejected keycloak realms").skills).toBeUndefined();
});
