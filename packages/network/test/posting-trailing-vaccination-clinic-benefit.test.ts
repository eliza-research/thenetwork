import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vaccination clinic benefit", "vaccination clinic benefit program", "vaccination clinic provided benefit", "vaccination clinic allowance benefit", "vaccination clinic stipend benefit", "vaccination clinic coverage benefit", "vaccination clinic perk benefit program", "vaccination clinic benefit provided", "employee vaccination clinic benefit", "vaccination clinic benefits", "vaccination clinic benefit included", "vaccination-clinic benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vaccination-clinic benefit program", "vaccination clinic benefit package", "includes vaccination clinic benefit", "free vaccination clinic benefit", "vaccination clinic benefit-program", "vaccination-clinic benefit-program", "vaccination clinic-benefit", "vaccination-clinic-benefit", "vaccination clinic-benefit program", "vaccination clinic benefit plan", "vaccination clinic benefit offered", "vaccination clinic benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vaccination clinic benefit.").must).toEqual(onlySql);
  expect(post("vaccination  clinic benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
