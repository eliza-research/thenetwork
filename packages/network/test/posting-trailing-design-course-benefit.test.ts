import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["design course benefit", "design course benefit program", "design course provided benefit", "design course allowance benefit", "design course stipend benefit", "design course coverage benefit", "design course perk benefit program", "design course access benefit program", "design course benefit provided", "employee design course benefit", "design course benefit program provided", "design course benefits", "design course benefit included", "design course benefit package", "includes design course benefit", "free design course benefit", "design course benefit-program", "design-course benefit-program", "design course benefit plan", "design course benefit offered", "design course benefits program", "design course-benefit", "design-course benefit", "design-course-benefit", "design course-benefit program", "design course benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee design course benefits", "design course benefits included", "design-course benefits", "design course benefits plan", "design course benefits offered", "includes design course benefits", "free design course benefits", "a design course benefit", "the design course benefit", "(design course benefit)", "design course benefit?", "design course benefit:", "design course benefits program provided", "design\u2013course benefit", "a design course benefits", "the design course benefits", "free design course benefits program", "includes design course benefit program", "free design course benefit program", "design course benefit available", "design course benefits available", "employee design course benefits program", "our design course benefit", "with design course benefit", "design course\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("design course benefit.").must).toEqual(onlySql);
  expect(post("design  course benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
