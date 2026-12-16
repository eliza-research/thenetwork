import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("matomo dashboards and umami dashboards read as gig skills like react", () => {
  expect(gig("matomo")).toMatchObject({ category: "dev_design", skills: ["matomo"] });
  expect(gig("matomo dashboards")).toMatchObject({ category: "dev_design", skills: ["matomo"] });
  expect(gig("umami dashboards")).toMatchObject({ category: "dev_design", skills: ["umami"] });
  expect(gig("matomo dashboards and umami dashboards")).toMatchObject({ category: "dev_design", skills: ["matomo", "umami"] });
  expect(gig("need matomo dashboards but python is not required")).toMatchObject({ category: "dev_design", skills: ["matomo"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("matomo dashboards not required").category).toBeUndefined();
  expect(gig("matomo dashboards not required").skills).toBeUndefined();
  expect(gig("declined umami dashboards").category).toBeUndefined();
  expect(gig("declined umami dashboards").skills).toBeUndefined();
  expect(gig("matomo dashboards are not required").category).toBeUndefined();
  expect(gig("matomo dashboards are not required").skills).toBeUndefined();
  expect(gig("umami dashboards are not needed").category).toBeUndefined();
  expect(gig("umami dashboards are not needed").skills).toBeUndefined();
  expect(gig("declined the umami dashboards").category).toBeUndefined();
  expect(gig("declined the umami dashboards").skills).toBeUndefined();
  expect(gig("matomo dashboards declined").category).toBeUndefined();
  expect(gig("matomo dashboards declined").skills).toBeUndefined();
  expect(gig("umami dashboards rejected").category).toBeUndefined();
  expect(gig("umami dashboards rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("matomo dashboards not necessary").category).toBeUndefined();
  expect(gig("matomo dashboards not necessary").skills).toBeUndefined();
  expect(gig("umami dashboards are unnecessary").category).toBeUndefined();
  expect(gig("umami dashboards are unnecessary").skills).toBeUndefined();
  expect(gig("matomo dashboards will not be needed").category).toBeUndefined();
  expect(gig("matomo dashboards will not be needed").skills).toBeUndefined();
  expect(gig("umami dashboards won't be needed").category).toBeUndefined();
  expect(gig("umami dashboards won't be needed").skills).toBeUndefined();
  expect(gig("matomo dashboards, not required").category).toBeUndefined();
  expect(gig("matomo dashboards, not required").skills).toBeUndefined();
  expect(gig("umami dashboards; not needed").category).toBeUndefined();
  expect(gig("umami dashboards; not needed").skills).toBeUndefined();
  expect(gig("matomo dashboards and umami dashboards are not required").category).toBeUndefined();
  expect(gig("matomo dashboards and umami dashboards are not required").skills).toBeUndefined();
  expect(gig("umami dashboards and matomo dashboards are not needed").category).toBeUndefined();
  expect(gig("umami dashboards and matomo dashboards are not needed").skills).toBeUndefined();
  expect(gig("need matomo dashboards but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["matomo"] });
  expect(gig("need matomo dashboards but umami dashboards is not required")).toMatchObject({ category: "dev_design", skills: ["matomo"] });
});
