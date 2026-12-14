import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["college admissions benefit", "college admissions benefit program", "college admissions provided benefit", "college admissions allowance benefit", "college admissions stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["college admissions coverage benefit", "college admissions perk benefit program", "college admissions benefit provided", "employee college admissions benefit", "college admissions benefits", "college admissions benefit included", "college-admissions benefit", "college-admissions benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("college admissions benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("academic advising").must).toEqual([...onlySql, { skill: "academic_advising", level: 2 }]);
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
