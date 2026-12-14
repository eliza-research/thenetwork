import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning allowance benefit", "learning allowance benefit program", "learning allowance provided benefit", "learning allowance allowance benefit", "learning allowance stipend benefit", "learning allowance coverage benefit", "learning allowance perk benefit program", "learning allowance benefit provided", "employee learning allowance benefit", "learning allowance benefits", "learning allowance benefit included", "learning-allowance benefit", "learning-allowance benefit program", "learning allowance benefit package", "includes learning allowance benefit", "free learning allowance benefit", "learning allowance benefit-program", "learning-allowance benefit-program", "learning allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning-allowance-benefit", "learning allowance-benefit program", "learning allowance benefit plan", "learning allowance benefit offered", "learning allowance benefits program", "learning allowance benefits package", "employee learning allowance benefits", "learning allowance benefits included", "learning-allowance benefits", "learning allowance benefits plan", "learning allowance benefits offered", "includes learning allowance benefits", "free learning allowance benefits", "a learning allowance benefit", "the learning allowance benefit", "(learning allowance benefit)", "learning allowance benefit?", "learning allowance benefit:", "learning\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("learning allowance benefit.").must).toEqual(onlySql);
  expect(post("learning  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
