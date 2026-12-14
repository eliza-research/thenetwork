import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["prescription drug benefit", "prescription drug benefit program", "prescription drug provided benefit", "prescription drug allowance benefit", "prescription drug stipend benefit", "prescription drug coverage benefit", "prescription drug perk benefit program", "prescription drug access benefit program", "prescription drug benefit provided", "employee prescription drug benefit", "prescription drug benefits", "prescription drug benefit included", "prescription-drug benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["prescription-drug benefit program", "prescription drug benefit package", "includes prescription drug benefit", "free prescription drug benefit", "prescription drug benefit-program", "prescription-drug benefit-program", "prescription drug-benefit", "prescription-drug-benefit", "prescription drug-benefit program", "prescription drug benefit plan", "prescription drug benefit offered", "prescription drug benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("prescription drug benefit.").must).toEqual(onlySql);
  expect(post("prescription  drug benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
