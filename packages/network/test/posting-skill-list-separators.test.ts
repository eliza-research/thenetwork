import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const must = (label: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, ${label}`).must;

test("a semicolon, pipe or bullet skill list is read item by item", () => {
  for (const label of ["requirements: SQL; Python; Excel", "must have SQL; Python; Excel", "requirements: SQL | Python | Excel", "requirements: - SQL - Python - Excel"])
    expect(must(label), label).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }, { skill: "excel", level: 2 }]);
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, nice to have: Python; Excel").nice).toEqual(["python", "excel"]);
});

test("a comma skill list and a following sentence are unchanged", () => {
  expect(must("requirements: SQL, Python, Excel.")).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }, { skill: "excel", level: 2 }]);
  expect(must("must have SQL. Python is a plus")).toEqual([{ skill: "sql", level: 2 }]);
});

test("a semicolon clause after the list is not a must-have skill", () => {
  expect(must("must have SQL; Python is a plus")).toEqual([{ skill: "sql", level: 2 }]);
  expect(must("requirements: SQL; Python is preferred")).toEqual([{ skill: "sql", level: 2 }]);
});
