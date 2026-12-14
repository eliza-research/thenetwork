import { describe, expect, test } from "vitest";
import { makeDatingPack } from "../src/packs/dating/index.ts";

const constraints = (tags: string[]) => makeDatingPack().ontology.constraints([{ tags } as never]);

describe("dating ontology romance constraints", () => {
  test("a valid age range and stated is/seeks still parse", () => {
    const c = constraints(["romance:is:woman", "romance:seeks:man", "romance:age:25-35"]);
    expect(c.romance).toEqual({ is: ["woman"], seeks: ["man"], ageMin: 25, ageMax: 35 });
  });
  test("a blank, non-finite or reversed age bound keeps the default range", () => {
    for (const age of ["25-", "-35", "abc-def", "25-Infinity", "35-25", "25-35-45", "0-35", "150-200", "121-130"]) {
      const c = constraints([`romance:age:${age}`]);
      expect([c.romance?.ageMin, c.romance?.ageMax]).toEqual([18, 120]);
    }
  });
  test("duplicate is/seeks/dealbreaker tags do not duplicate entries", () => {
    const c = constraints(["romance:is:woman", "romance:is:Woman", "romance:seeks:man", "romance:seeks:man", "dating:dealbreaker:smoker", "slop:dealbreaker:smoker"]);
    expect(c.romance?.is).toEqual(["woman"]);
    expect(c.romance?.seeks).toEqual(["man"]);
    expect(c.dealbreakers).toEqual(["smoker"]);
  });
});
