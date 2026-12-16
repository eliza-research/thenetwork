import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ghostcms entries and tinacms entries read as gig skills like react", () => {
  expect(gig("ghostcms")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("ghostcms entries")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("tinacms")).toMatchObject({ category: "dev_design", skills: ["tinacms"] });
  expect(gig("ghostcms entries and tinacms entries")).toMatchObject({ category: "dev_design", skills: ["ghostcms", "tinacms"] });
  expect(gig("need ghostcms entries but python is not required")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("need ghostcms entries, python not required")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("need tinacms entries, python not required")).toMatchObject({ category: "dev_design", skills: ["tinacms"] });
  expect(gig("need ghostcms entries, tinacms not required")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("need tinacms entries, ghostcms not required")).toMatchObject({ category: "dev_design", skills: ["tinacms"] });
  expect(gig("need ghostcms entries, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("need tinacms entries, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["tinacms"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ghostcms entries not required").category).toBeUndefined();
  expect(gig("ghostcms entries not required").skills).toBeUndefined();
  expect(gig("declined tinacms entries").category).toBeUndefined();
  expect(gig("declined tinacms entries").skills).toBeUndefined();
  expect(gig("ghostcms entries are not required").category).toBeUndefined();
  expect(gig("ghostcms entries are not required").skills).toBeUndefined();
  expect(gig("tinacms entries are not needed").category).toBeUndefined();
  expect(gig("tinacms entries are not needed").skills).toBeUndefined();
  expect(gig("declined the tinacms entries").category).toBeUndefined();
  expect(gig("declined the tinacms entries").skills).toBeUndefined();
  expect(gig("ghostcms entries declined").category).toBeUndefined();
  expect(gig("ghostcms entries declined").skills).toBeUndefined();
  expect(gig("tinacms entries rejected").category).toBeUndefined();
  expect(gig("tinacms entries rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ghostcms entries not necessary").category).toBeUndefined();
  expect(gig("ghostcms entries not necessary").skills).toBeUndefined();
  expect(gig("tinacms entries are unnecessary").category).toBeUndefined();
  expect(gig("tinacms entries are unnecessary").skills).toBeUndefined();
  expect(gig("ghostcms entries will not be needed").category).toBeUndefined();
  expect(gig("ghostcms entries will not be needed").skills).toBeUndefined();
  expect(gig("tinacms entries won't be needed").category).toBeUndefined();
  expect(gig("tinacms entries won't be needed").skills).toBeUndefined();
  expect(gig("ghostcms entries, not required").category).toBeUndefined();
  expect(gig("ghostcms entries, not required").skills).toBeUndefined();
  expect(gig("tinacms entries; not needed").category).toBeUndefined();
  expect(gig("tinacms entries; not needed").skills).toBeUndefined();
  expect(gig("ghostcms entries and tinacms entries are not required").category).toBeUndefined();
  expect(gig("ghostcms entries and tinacms entries are not required").skills).toBeUndefined();
  expect(gig("tinacms entries and ghostcms entries are not needed").category).toBeUndefined();
  expect(gig("tinacms entries and ghostcms entries are not needed").skills).toBeUndefined();
  expect(gig("need ghostcms entries but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
  expect(gig("need ghostcms entries but tinacms entries is not required")).toMatchObject({ category: "dev_design", skills: ["ghostcms"] });
});
