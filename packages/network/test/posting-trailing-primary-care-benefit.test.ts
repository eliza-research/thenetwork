import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["primary care benefit", "primary care benefit program", "primary care provided benefit", "primary care allowance benefit", "primary care stipend benefit", "primary care coverage benefit", "primary care perk benefit program", "primary care access benefit program", "primary care benefit provided", "employee primary care benefit", "primary care benefit program provided", "primary care benefits", "primary care benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["primary-care benefit", "primary-care benefit program", "primary care benefit package", "includes primary care benefit", "free primary care benefit", "primary care benefit-program", "primary-care benefit-program", "primary care-benefit", "primary-care-benefit", "primary care-benefit program", "primary care benefit plan", "primary care benefit offered", "primary care benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("primary care benefit.").must).toEqual(onlySql);
  expect(post("primary  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
