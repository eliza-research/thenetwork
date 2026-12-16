import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("lucidchart diagrams and drawio diagrams read as gig skills like react", () => {
  expect(gig("lucidchart")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("lucidchart diagrams")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("drawio")).toMatchObject({ category: "dev_design", skills: ["drawio"] });
  expect(gig("lucidchart diagrams and drawio diagrams")).toMatchObject({ category: "dev_design", skills: ["lucidchart", "drawio"] });
  expect(gig("need lucidchart diagrams but python is not required")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("need lucidchart diagrams, python not required")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("need drawio diagrams, python not required")).toMatchObject({ category: "dev_design", skills: ["drawio"] });
  expect(gig("need lucidchart diagrams, drawio not required")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("need drawio diagrams, lucidchart not required")).toMatchObject({ category: "dev_design", skills: ["drawio"] });
  expect(gig("need lucidchart diagrams, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("need drawio diagrams, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["drawio"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lucidchart diagrams not required").category).toBeUndefined();
  expect(gig("lucidchart diagrams not required").skills).toBeUndefined();
  expect(gig("declined drawio diagrams").category).toBeUndefined();
  expect(gig("declined drawio diagrams").skills).toBeUndefined();
  expect(gig("lucidchart diagrams are not required").category).toBeUndefined();
  expect(gig("lucidchart diagrams are not required").skills).toBeUndefined();
  expect(gig("drawio diagrams are not needed").category).toBeUndefined();
  expect(gig("drawio diagrams are not needed").skills).toBeUndefined();
  expect(gig("declined the drawio diagrams").category).toBeUndefined();
  expect(gig("declined the drawio diagrams").skills).toBeUndefined();
  expect(gig("lucidchart diagrams declined").category).toBeUndefined();
  expect(gig("lucidchart diagrams declined").skills).toBeUndefined();
  expect(gig("drawio diagrams rejected").category).toBeUndefined();
  expect(gig("drawio diagrams rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lucidchart diagrams not necessary").category).toBeUndefined();
  expect(gig("lucidchart diagrams not necessary").skills).toBeUndefined();
  expect(gig("drawio diagrams are unnecessary").category).toBeUndefined();
  expect(gig("drawio diagrams are unnecessary").skills).toBeUndefined();
  expect(gig("lucidchart diagrams will not be needed").category).toBeUndefined();
  expect(gig("lucidchart diagrams will not be needed").skills).toBeUndefined();
  expect(gig("drawio diagrams won't be needed").category).toBeUndefined();
  expect(gig("drawio diagrams won't be needed").skills).toBeUndefined();
  expect(gig("lucidchart diagrams, not required").category).toBeUndefined();
  expect(gig("lucidchart diagrams, not required").skills).toBeUndefined();
  expect(gig("drawio diagrams; not needed").category).toBeUndefined();
  expect(gig("drawio diagrams; not needed").skills).toBeUndefined();
  expect(gig("lucidchart diagrams and drawio diagrams are not required").category).toBeUndefined();
  expect(gig("lucidchart diagrams and drawio diagrams are not required").skills).toBeUndefined();
  expect(gig("drawio diagrams and lucidchart diagrams are not needed").category).toBeUndefined();
  expect(gig("drawio diagrams and lucidchart diagrams are not needed").skills).toBeUndefined();
  expect(gig("need lucidchart diagrams but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
  expect(gig("need lucidchart diagrams but drawio diagrams is not required")).toMatchObject({ category: "dev_design", skills: ["lucidchart"] });
});
