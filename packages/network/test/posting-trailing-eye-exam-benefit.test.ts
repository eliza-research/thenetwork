import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["eye exam benefit", "eye exam benefit program", "eye exam provided benefit", "eye exam allowance benefit", "eye exam stipend benefit", "eye exam coverage benefit", "eye exam perk benefit program", "eye exam access benefit program", "eye exam benefit provided", "employee eye exam benefit", "eye exam benefit program provided", "eye exam benefits", "eye exam benefit included", "eye exam benefit package", "includes eye exam benefit", "free eye exam benefit", "eye exam benefit-program", "eye-exam benefit-program", "eye exam benefit plan", "eye exam benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["eye exam benefits program", "eye exam-benefit", "eye-exam benefit", "eye-exam-benefit", "eye exam-benefit program", "eye exam benefits package", "employee eye exam benefits", "eye exam benefits included", "eye-exam benefits", "eye exam benefits plan", "eye exam benefits offered", "includes eye exam benefits", "free eye exam benefits", "a eye exam benefit", "the eye exam benefit", "(eye exam benefit)", "eye exam benefit?", "eye exam benefit:", "eye exam benefits program provided", "eye\u2013exam benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("eye exam benefit.").must).toEqual(onlySql);
  expect(post("eye  exam benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
