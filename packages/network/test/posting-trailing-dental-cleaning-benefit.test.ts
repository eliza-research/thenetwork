import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental cleaning benefit", "dental cleaning benefit program", "dental cleaning provided benefit", "dental cleaning allowance benefit", "dental cleaning stipend benefit", "dental cleaning coverage benefit", "dental cleaning perk benefit program", "dental cleaning access benefit program", "dental cleaning benefit provided", "employee dental cleaning benefit", "dental cleaning benefit program provided", "dental cleaning benefits", "dental cleaning benefit included", "dental cleaning benefit package", "includes dental cleaning benefit", "free dental cleaning benefit", "dental cleaning benefit-program", "dental-cleaning benefit-program", "dental cleaning benefit plan", "dental cleaning benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dental cleaning benefits program", "dental cleaning-benefit", "dental-cleaning benefit", "dental-cleaning-benefit", "dental cleaning-benefit program", "dental cleaning benefits package", "employee dental cleaning benefits", "dental cleaning benefits included", "dental-cleaning benefits", "dental cleaning benefits plan", "dental cleaning benefits offered", "includes dental cleaning benefits", "free dental cleaning benefits", "a dental cleaning benefit", "the dental cleaning benefit", "(dental cleaning benefit)", "dental cleaning benefit?", "dental cleaning benefit:", "dental\u2013cleaning benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental cleaning benefit.").must).toEqual(onlySql);
  expect(post("dental  cleaning benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
