import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["allergy testing benefit", "allergy testing benefit program", "allergy testing provided benefit", "allergy testing allowance benefit", "allergy testing stipend benefit", "allergy testing coverage benefit", "allergy testing perk benefit program", "allergy testing access benefit program", "allergy testing benefit provided", "employee allergy testing benefit", "allergy testing benefit program provided", "allergy testing benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["allergy testing benefit included", "allergy-testing benefit", "allergy-testing benefit program", "allergy testing benefit package", "includes allergy testing benefit", "free allergy testing benefit", "allergy testing benefit-program", "allergy-testing benefit-program", "allergy testing-benefit", "allergy-testing-benefit", "allergy testing-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("allergy testing benefit.").must).toEqual(onlySql);
  expect(post("allergy  testing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("laboratory testing").must).toEqual([...onlySql, { skill: "laboratory_testing", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
