import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["housing assistance benefit", "housing assistance benefit program", "housing assistance provided benefit", "housing assistance allowance benefit", "housing assistance stipend benefit", "housing assistance coverage benefit", "housing assistance perk benefit program", "housing assistance benefit provided", "employee housing assistance benefit", "housing assistance benefits", "housing assistance benefit included", "housing-assistance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["housing-assistance benefit program", "housing assistance benefit package", "includes housing assistance benefit", "free housing assistance benefit", "housing assistance benefit-program", "housing-assistance benefit-program", "housing assistance-benefit", "housing-assistance-benefit", "housing assistance-benefit program", "housing assistance benefit plan", "housing assistance benefit offered", "housing assistance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("housing assistance benefit.").must).toEqual(onlySql);
  expect(post("housing  assistance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
