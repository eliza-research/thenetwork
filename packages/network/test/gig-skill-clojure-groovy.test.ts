import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("clojure and groovy programming read as gig skills like python", () => {
  expect(gig("clojure")).toMatchObject({ category: "dev_design", skills: ["clojure"] });
  expect(gig("groovy programming")).toMatchObject({ category: "dev_design", skills: ["groovy"] });
  expect(gig("groovy developers")).toMatchObject({ category: "dev_design", skills: ["groovy"] });
  expect(gig("clojure and groovy scripts")).toMatchObject({ category: "dev_design", skills: ["clojure", "groovy"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("a groovy tune").skills).toBeUndefined();
});
