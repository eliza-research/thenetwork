import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["blood pressure monitor benefit", "blood pressure monitor benefit program", "blood pressure monitor provided benefit", "blood pressure monitor allowance benefit", "blood pressure monitor stipend benefit", "blood pressure monitor coverage benefit", "blood pressure monitor benefit provided", "employee blood pressure monitor benefit", "blood pressure monitor benefits", "blood pressure monitor benefit included", "blood-pressure-monitor benefit", "blood-pressure-monitor benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["blood pressure monitor benefit package", "includes blood pressure monitor benefit", "free blood pressure monitor benefit", "blood pressure monitor benefit-program", "blood-pressure-monitor benefit-program", "blood pressure monitor-benefit", "blood pressure-monitor benefit", "blood pressure-monitor-benefit", "blood-pressure monitor benefit", "blood-pressure monitor-benefit", "blood-pressure-monitor-benefit", "blood pressure monitor-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("blood pressure monitor benefit.").must).toEqual(onlySql);
  expect(post("blood  pressure monitor benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
