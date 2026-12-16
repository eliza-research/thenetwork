import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("bulma styles and picocss styles read as gig skills like react", () => {
  expect(gig("bulma")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("bulma styles")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("picocss")).toMatchObject({ category: "dev_design", skills: ["picocss"] });
  expect(gig("bulma styles and picocss styles")).toMatchObject({ category: "dev_design", skills: ["bulma", "picocss"] });
  expect(gig("need bulma styles but python is not required")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("need bulma styles, python not required")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("need picocss styles, python not required")).toMatchObject({ category: "dev_design", skills: ["picocss"] });
  expect(gig("need bulma styles, picocss not required")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("need picocss styles, bulma not required")).toMatchObject({ category: "dev_design", skills: ["picocss"] });
  expect(gig("need bulma styles, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("need picocss styles, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["picocss"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("bulma styles not required").category).toBeUndefined();
  expect(gig("bulma styles not required").skills).toBeUndefined();
  expect(gig("declined picocss styles").category).toBeUndefined();
  expect(gig("declined picocss styles").skills).toBeUndefined();
  expect(gig("bulma styles are not required").category).toBeUndefined();
  expect(gig("bulma styles are not required").skills).toBeUndefined();
  expect(gig("picocss styles are not needed").category).toBeUndefined();
  expect(gig("picocss styles are not needed").skills).toBeUndefined();
  expect(gig("declined the picocss styles").category).toBeUndefined();
  expect(gig("declined the picocss styles").skills).toBeUndefined();
  expect(gig("bulma styles declined").category).toBeUndefined();
  expect(gig("bulma styles declined").skills).toBeUndefined();
  expect(gig("picocss styles rejected").category).toBeUndefined();
  expect(gig("picocss styles rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("bulma styles not necessary").category).toBeUndefined();
  expect(gig("bulma styles not necessary").skills).toBeUndefined();
  expect(gig("picocss styles are unnecessary").category).toBeUndefined();
  expect(gig("picocss styles are unnecessary").skills).toBeUndefined();
  expect(gig("bulma styles will not be needed").category).toBeUndefined();
  expect(gig("bulma styles will not be needed").skills).toBeUndefined();
  expect(gig("picocss styles won't be needed").category).toBeUndefined();
  expect(gig("picocss styles won't be needed").skills).toBeUndefined();
  expect(gig("bulma styles, not required").category).toBeUndefined();
  expect(gig("bulma styles, not required").skills).toBeUndefined();
  expect(gig("picocss styles; not needed").category).toBeUndefined();
  expect(gig("picocss styles; not needed").skills).toBeUndefined();
  expect(gig("bulma styles and picocss styles are not required").category).toBeUndefined();
  expect(gig("bulma styles and picocss styles are not required").skills).toBeUndefined();
  expect(gig("picocss styles and bulma styles are not needed").category).toBeUndefined();
  expect(gig("picocss styles and bulma styles are not needed").skills).toBeUndefined();
  expect(gig("need bulma styles but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
  expect(gig("need bulma styles but picocss styles is not required")).toMatchObject({ category: "dev_design", skills: ["bulma"] });
});
