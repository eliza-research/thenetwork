import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a years-of-experience item is not a must-have skill", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, requirements: SQL, 3-5 years experience").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have 3 years experience, SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, 5+ years of experience").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a stated skill list is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
