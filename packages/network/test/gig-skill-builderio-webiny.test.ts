import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("builderio pages and webiny models read as gig skills like react", () => {
  expect(gig("builderio")).toMatchObject({ category: "dev_design", skills: ["builderio"] });
  expect(gig("builderio pages")).toMatchObject({ category: "dev_design", skills: ["builderio"] });
  expect(gig("webiny")).toMatchObject({ category: "dev_design", skills: ["webiny"] });
  expect(gig("builderio pages and webiny models")).toMatchObject({ category: "dev_design", skills: ["builderio", "webiny"] });
  expect(gig("need builderio pages but python is not required")).toMatchObject({ category: "dev_design", skills: ["builderio"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("builderio pages not required").category).toBeUndefined();
  expect(gig("builderio pages not required").skills).toBeUndefined();
  expect(gig("declined webiny models").category).toBeUndefined();
  expect(gig("declined webiny models").skills).toBeUndefined();
  expect(gig("builderio pages are not required").category).toBeUndefined();
  expect(gig("builderio pages are not required").skills).toBeUndefined();
  expect(gig("webiny models are not needed").category).toBeUndefined();
  expect(gig("webiny models are not needed").skills).toBeUndefined();
  expect(gig("declined the webiny models").category).toBeUndefined();
  expect(gig("declined the webiny models").skills).toBeUndefined();
  expect(gig("builderio pages declined").category).toBeUndefined();
  expect(gig("builderio pages declined").skills).toBeUndefined();
  expect(gig("webiny models rejected").category).toBeUndefined();
  expect(gig("webiny models rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
