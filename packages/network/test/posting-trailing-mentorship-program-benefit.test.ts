import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mentorship program benefit", "mentorship program benefit program", "mentorship program provided benefit", "mentorship program allowance benefit", "mentorship program stipend benefit", "mentorship program coverage benefit", "mentorship program perk benefit program", "mentorship program benefit provided", "employee mentorship program benefit", "mentorship program benefits", "mentorship program benefit included", "mentorship program benefit package", "includes mentorship program benefit", "free mentorship program benefit", "mentorship program benefit-program", "mentorship-program benefit-program", "mentorship program benefit plan", "mentorship program benefit offered", "mentorship program benefits program", "mentorship program-benefit", "mentorship-program benefit", "mentorship-program-benefit", "mentorship program-benefit program", "mentorship program benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee mentorship program benefits", "mentorship program benefits included", "mentorship-program benefits", "mentorship program benefits plan", "mentorship program benefits offered", "includes mentorship program benefits", "free mentorship program benefits", "a mentorship program benefit", "the mentorship program benefit", "(mentorship program benefit)", "mentorship program benefit?", "mentorship program benefit:", "mentorship\u2013program benefit", "a mentorship program benefits", "the mentorship program benefits", "free mentorship program benefits program", "free mentorship program benefit program", "mentorship program benefit available", "mentorship program benefits available", "our mentorship program benefit", "with mentorship program benefit", "mentorship program\u2013benefit", "mentorship program benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mentorship program benefit.").must).toEqual(onlySql);
  expect(post("mentorship  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
