import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision insurance benefit", "vision insurance benefit program", "vision insurance provided benefit", "vision insurance allowance benefit", "vision insurance stipend benefit", "vision insurance coverage benefit", "vision insurance perk benefit program", "vision insurance access benefit program", "vision insurance benefit provided", "employee vision insurance benefit", "vision insurance benefits", "vision insurance benefit included", "vision-insurance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vision-insurance benefit program", "vision insurance benefit package", "includes vision insurance benefit", "free vision insurance benefit", "vision insurance benefit-program", "vision-insurance benefit-program", "vision insurance-benefit", "vision-insurance-benefit", "vision insurance-benefit program", "vision insurance benefit plan", "vision insurance benefit offered", "vision insurance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision insurance benefit.").must).toEqual(onlySql);
  expect(post("vision  insurance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
