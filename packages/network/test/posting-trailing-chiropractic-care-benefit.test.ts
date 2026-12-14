import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["chiropractic care benefit", "chiropractic care benefit program", "chiropractic care provided benefit", "chiropractic care allowance benefit", "chiropractic care stipend benefit", "chiropractic care coverage benefit", "chiropractic care perk benefit program", "chiropractic care access benefit program", "chiropractic care benefit provided", "employee chiropractic care benefit", "chiropractic care benefits", "chiropractic care benefit included", "chiropractic care benefit package", "includes chiropractic care benefit", "free chiropractic care benefit", "chiropractic care benefit-program", "chiropractic-care benefit-program", "chiropractic care benefit plan", "chiropractic care benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["chiropractic care benefits program", "chiropractic care-benefit", "chiropractic-care benefit", "chiropractic-care-benefit", "chiropractic care-benefit program", "chiropractic care benefits package", "employee chiropractic care benefits", "chiropractic care benefits included", "chiropractic-care benefits", "chiropractic care benefits plan", "chiropractic care benefits offered", "includes chiropractic care benefits", "free chiropractic care benefits", "a chiropractic care benefit", "the chiropractic care benefit", "(chiropractic care benefit)", "chiropractic care benefit?", "chiropractic care benefit:", "chiropractic\u2013care benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("chiropractic care benefit.").must).toEqual(onlySql);
  expect(post("chiropractic  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
