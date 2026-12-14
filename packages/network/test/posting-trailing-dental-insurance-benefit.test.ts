import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental insurance benefit", "dental insurance benefit program", "dental insurance provided benefit", "dental insurance allowance benefit", "dental insurance stipend benefit", "dental insurance coverage benefit", "dental insurance perk benefit program", "dental insurance access benefit program", "dental insurance benefit provided", "employee dental insurance benefit", "dental insurance benefits", "dental insurance benefit included", "dental-insurance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dental-insurance benefit program", "dental insurance benefit package", "includes dental insurance benefit", "free dental insurance benefit", "dental insurance benefit-program", "dental-insurance benefit-program", "dental insurance-benefit", "dental-insurance-benefit", "dental insurance-benefit program", "dental insurance benefit plan", "dental insurance benefit offered", "dental insurance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental insurance benefit.").must).toEqual(onlySql);
  expect(post("dental  insurance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
