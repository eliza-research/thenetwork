import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision exam benefit", "vision exam benefit program", "vision exam provided benefit", "vision exam allowance benefit", "vision exam stipend benefit", "vision exam coverage benefit", "vision exam perk benefit program", "vision exam access benefit program", "vision exam benefit provided", "employee vision exam benefit", "vision exam benefit program provided", "vision exam benefits", "vision exam benefit included", "vision exam benefit package", "includes vision exam benefit", "free vision exam benefit", "vision exam benefit-program", "vision-exam benefit-program", "vision exam benefit plan", "vision exam benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vision exam benefits program", "vision exam-benefit", "vision-exam benefit", "vision-exam-benefit", "vision exam-benefit program", "vision exam benefits package", "employee vision exam benefits", "vision exam benefits included", "vision-exam benefits", "vision exam benefits plan", "vision exam benefits offered", "includes vision exam benefits", "free vision exam benefits", "a vision exam benefit", "the vision exam benefit", "(vision exam benefit)", "vision exam benefit?", "vision exam benefit:", "vision exam benefits program provided", "vision\u2013exam benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision exam benefit.").must).toEqual(onlySql);
  expect(post("vision  exam benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
