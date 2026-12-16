import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("zitadel logins and fusionauth logins read as gig skills like react", () => {
  expect(gig("zitadel")).toMatchObject({ category: "dev_design", skills: ["zitadel"] });
  expect(gig("zitadel logins")).toMatchObject({ category: "dev_design", skills: ["zitadel"] });
  expect(gig("fusionauth")).toMatchObject({ category: "dev_design", skills: ["fusionauth"] });
  expect(gig("zitadel logins and fusionauth logins")).toMatchObject({ category: "dev_design", skills: ["zitadel", "fusionauth"] });
  expect(gig("need zitadel logins but python is not required")).toMatchObject({ category: "dev_design", skills: ["zitadel"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("zitadel logins not required").category).toBeUndefined();
  expect(gig("zitadel logins not required").skills).toBeUndefined();
  expect(gig("declined fusionauth logins").category).toBeUndefined();
  expect(gig("declined fusionauth logins").skills).toBeUndefined();
  expect(gig("zitadel logins are not required").category).toBeUndefined();
  expect(gig("zitadel logins are not required").skills).toBeUndefined();
  expect(gig("fusionauth logins are not needed").category).toBeUndefined();
  expect(gig("fusionauth logins are not needed").skills).toBeUndefined();
  expect(gig("declined the fusionauth logins").category).toBeUndefined();
  expect(gig("declined the fusionauth logins").skills).toBeUndefined();
  expect(gig("zitadel logins declined").category).toBeUndefined();
  expect(gig("zitadel logins declined").skills).toBeUndefined();
  expect(gig("fusionauth logins rejected").category).toBeUndefined();
  expect(gig("fusionauth logins rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("zitadel logins not necessary").category).toBeUndefined();
  expect(gig("zitadel logins not necessary").skills).toBeUndefined();
  expect(gig("zitadel logins are unnecessary").category).toBeUndefined();
  expect(gig("zitadel logins are unnecessary").skills).toBeUndefined();
  expect(gig("zitadel logins will not be needed").category).toBeUndefined();
  expect(gig("zitadel logins will not be needed").skills).toBeUndefined();
  expect(gig("zitadel logins won't be needed").category).toBeUndefined();
  expect(gig("zitadel logins won't be needed").skills).toBeUndefined();
  expect(gig("fusionauth logins not necessary").category).toBeUndefined();
  expect(gig("fusionauth logins not necessary").skills).toBeUndefined();
  expect(gig("need zitadel logins but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["zitadel"] });
  expect(gig("zitadel logins are necessary")).toMatchObject({ category: "dev_design", skills: ["zitadel"] });
});
