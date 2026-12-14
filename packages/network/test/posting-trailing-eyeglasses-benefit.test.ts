import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["eyeglasses benefit", "eyeglasses benefit program", "eyeglasses provided benefit", "eyeglasses allowance benefit", "eyeglasses stipend benefit", "eyeglasses coverage benefit", "eyeglasses perk benefit program", "eyeglasses access benefit program", "eyeglasses benefit provided", "employee eyeglasses benefit", "eyeglasses benefit program provided", "eyeglasses benefits", "eyeglasses benefit included", "eyeglasses benefit package", "includes eyeglasses benefit", "free eyeglasses benefit", "eyeglasses benefit-program", "eyeglasses benefit plan", "eyeglasses benefit offered", "eyeglasses benefits program", "eyeglasses-benefit", "eyeglasses-benefit program", "eyeglasses benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee eyeglasses benefits", "eyeglasses benefits included", "eyeglasses benefits plan", "eyeglasses benefits offered", "includes eyeglasses benefits", "free eyeglasses benefits", "a eyeglasses benefit", "the eyeglasses benefit", "(eyeglasses benefit)", "eyeglasses benefit?", "eyeglasses benefit:", "eyeglasses benefits program provided", "a eyeglasses benefits", "the eyeglasses benefits", "free eyeglasses benefits program", "includes eyeglasses benefit program", "free eyeglasses benefit program", "eyeglasses benefit available", "eyeglasses benefits available", "employee eyeglasses benefits program", "our eyeglasses benefit", "with eyeglasses benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("eyeglasses benefit.").must).toEqual(onlySql);
  expect(post("eyeglasses  benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
