import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["personal trainer benefit", "personal trainer benefit program", "personal trainer provided benefit", "personal trainer allowance benefit", "personal trainer stipend benefit", "personal trainer coverage benefit", "personal trainer perk benefit program", "personal trainer access benefit program", "personal trainer benefit provided", "employee personal trainer benefit", "personal trainer benefits", "personal trainer benefit included", "personal trainer benefit package", "includes personal trainer benefit", "free personal trainer benefit", "personal trainer benefit-program", "personal-trainer benefit-program", "personal trainer benefit plan", "personal trainer benefit offered", "personal trainer benefits program", "personal trainer-benefit", "personal-trainer benefit", "personal-trainer-benefit", "personal trainer-benefit program", "personal trainer benefits package", "employee personal trainer benefits", "personal trainer benefits included", "personal-trainer benefits", "personal trainer benefits plan", "personal trainer benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes personal trainer benefits", "free personal trainer benefits", "a personal trainer benefit", "the personal trainer benefit", "(personal trainer benefit)", "personal trainer benefit?", "personal trainer benefit:", "personal\u2013trainer benefit", "a personal trainer benefits", "the personal trainer benefits", "free personal trainer benefits program", "free personal trainer benefit program", "personal trainer benefit available", "personal trainer benefits available", "our personal trainer benefit", "with personal trainer benefit", "personal trainer\u2013benefit", "personal trainer benefit for employees", "personal trainer benefits for employees", "personal trainer benefit for staff", "personal trainer benefits for staff", "personal trainer benefit for all staff", "personal trainer benefits for all staff", "personal\u2014trainer benefit", "personal trainer\u2014benefit", "personal\u2014trainer benefits", "personal trainer\u2014benefits", "personal\u2013trainer benefits", "personal trainer\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("personal trainer benefit.").must).toEqual(onlySql);
  expect(post("personal  trainer benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
