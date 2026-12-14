import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["onsite clinic benefit", "onsite clinic benefit program", "onsite clinic provided benefit", "onsite clinic allowance benefit", "onsite clinic stipend benefit", "onsite clinic coverage benefit", "onsite clinic perk benefit program", "onsite clinic access benefit program", "onsite clinic benefit provided", "employee onsite clinic benefit", "onsite clinic benefit program provided", "onsite clinic benefits", "onsite clinic benefit included", "onsite-clinic benefit", "onsite-clinic benefit program", "onsite clinic benefit package", "includes onsite clinic benefit", "free onsite clinic benefit", "onsite clinic benefit-program", "onsite-clinic benefit-program", "onsite clinic-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["onsite-clinic-benefit", "onsite clinic-benefit program", "onsite clinic benefit plan", "onsite clinic benefit offered", "onsite clinic benefits program", "onsite clinic benefits package", "employee onsite clinic benefits", "onsite clinic benefits included", "onsite-clinic benefits", "onsite clinic benefits plan", "onsite clinic benefits offered", "includes onsite clinic benefits", "free onsite clinic benefits", "a onsite clinic benefit", "the onsite clinic benefit", "(onsite clinic benefit)", "onsite clinic benefit?", "onsite clinic benefit:", "onsite clinic benefits program provided", "onsite\u2013clinic benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("onsite clinic benefit.").must).toEqual(onlySql);
  expect(post("onsite  clinic benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
