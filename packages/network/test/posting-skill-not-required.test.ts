import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("a skill stated as not required is not saved as a must-have", () => {
  expect(parsePosting(base + "must have SQL, no Python required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "must have SQL, Python not required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "must have SQL, no Python").must).toEqual([{ skill: "sql", level: 2 }]);
  for (const negated of ["do not need Python", "don't need Python", "no need for Python", "Python not a requirement", "Python optional"]) {
    expect(parsePosting(base + "must have SQL, " + negated).must).toEqual([{ skill: "sql", level: 2 }]);
  }
  expect(parsePosting(base + "must have SQL and Python, no experience needed").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
});

test("stated must and nice skills are unchanged", () => {
  expect(parsePosting(base + "must have SQL, Python").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
  expect(parsePosting(base + "must have SQL. Nice to have: Python").nice).toEqual(["python"]);
});

test("an a-plus skill in the must list is a nice-to-have, not a must", () => {
  const d = parsePosting("hiring a data analyst, $90k-$120k, remote, must have SQL, Python a plus");
  expect(d.must?.map(x => x.skill)).toEqual(["sql"]);
  expect(d.nice).toContain("python");
  const e = parsePosting("hiring a data analyst, $90k-$120k, remote, must have SQL and Python preferred");
  expect(e.must?.map(x => x.skill)).toEqual(["sql"]);
  expect(e.nice).toContain("python");
});
