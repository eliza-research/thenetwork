import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("chargebee subscriptions and recurly subscriptions read as gig skills like react", () => {
  expect(gig("chargebee")).toMatchObject({ category: "dev_design", skills: ["chargebee"] });
  expect(gig("chargebee subscriptions")).toMatchObject({ category: "dev_design", skills: ["chargebee"] });
  expect(gig("recurly")).toMatchObject({ category: "dev_design", skills: ["recurly"] });
  expect(gig("chargebee subscriptions and recurly subscriptions")).toMatchObject({ category: "dev_design", skills: ["chargebee", "recurly"] });
  expect(gig("need chargebee subscriptions but python is not required")).toMatchObject({ category: "dev_design", skills: ["chargebee"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("chargebee subscriptions not required").category).toBeUndefined();
  expect(gig("chargebee subscriptions not required").skills).toBeUndefined();
  expect(gig("declined recurly subscriptions").category).toBeUndefined();
  expect(gig("declined recurly subscriptions").skills).toBeUndefined();
  expect(gig("chargebee subscriptions are not required").category).toBeUndefined();
  expect(gig("chargebee subscriptions are not required").skills).toBeUndefined();
  expect(gig("recurly subscriptions are not needed").category).toBeUndefined();
  expect(gig("recurly subscriptions are not needed").skills).toBeUndefined();
  expect(gig("declined the recurly subscriptions").category).toBeUndefined();
  expect(gig("declined the recurly subscriptions").skills).toBeUndefined();
  expect(gig("chargebee subscriptions declined").category).toBeUndefined();
  expect(gig("chargebee subscriptions declined").skills).toBeUndefined();
  expect(gig("recurly subscriptions rejected").category).toBeUndefined();
  expect(gig("recurly subscriptions rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("chargebee subscriptions not necessary").category).toBeUndefined();
  expect(gig("chargebee subscriptions not necessary").skills).toBeUndefined();
  expect(gig("recurly subscriptions are unnecessary").category).toBeUndefined();
  expect(gig("recurly subscriptions are unnecessary").skills).toBeUndefined();
  expect(gig("chargebee subscriptions will not be needed").category).toBeUndefined();
  expect(gig("chargebee subscriptions will not be needed").skills).toBeUndefined();
  expect(gig("recurly subscriptions won't be needed").category).toBeUndefined();
  expect(gig("recurly subscriptions won't be needed").skills).toBeUndefined();
  expect(gig("chargebee subscriptions, not required").category).toBeUndefined();
  expect(gig("chargebee subscriptions, not required").skills).toBeUndefined();
  expect(gig("recurly subscriptions; not needed").category).toBeUndefined();
  expect(gig("recurly subscriptions; not needed").skills).toBeUndefined();
  expect(gig("chargebee subscriptions and recurly subscriptions are not required").category).toBeUndefined();
  expect(gig("chargebee subscriptions and recurly subscriptions are not required").skills).toBeUndefined();
  expect(gig("recurly subscriptions and chargebee subscriptions are not needed").category).toBeUndefined();
  expect(gig("recurly subscriptions and chargebee subscriptions are not needed").skills).toBeUndefined();
  expect(gig("need chargebee subscriptions but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["chargebee"] });
  expect(gig("need chargebee subscriptions but recurly subscriptions is not required")).toMatchObject({ category: "dev_design", skills: ["chargebee"] });
});
