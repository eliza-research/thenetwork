import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["buddy program benefit", "buddy program benefit program", "buddy program provided benefit", "buddy program allowance benefit", "buddy program stipend benefit", "buddy program coverage benefit", "buddy program perk benefit program", "buddy program access benefit program", "buddy program benefit provided", "employee buddy program benefit", "buddy program benefit program provided", "buddy program benefits", "buddy program benefit included", "buddy program benefit package", "includes buddy program benefit", "free buddy program benefit", "buddy program benefit-program", "buddy-program benefit-program", "buddy program benefit plan", "buddy program benefit offered", "buddy program benefits program", "buddy program-benefit", "buddy-program benefit", "buddy-program-benefit", "buddy program-benefit program", "buddy program benefits package", "employee buddy program benefits", "buddy program benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["buddy-program benefits", "buddy program benefits plan", "buddy program benefits offered", "includes buddy program benefits", "free buddy program benefits", "a buddy program benefit", "the buddy program benefit", "(buddy program benefit)", "buddy program benefit?", "buddy program benefit:", "buddy program benefits program provided", "buddy\u2013program benefit", "a buddy program benefits", "the buddy program benefits", "free buddy program benefits program", "includes buddy program benefit program", "free buddy program benefit program", "buddy program benefit available", "buddy program benefits available", "employee buddy program benefits program", "our buddy program benefit", "with buddy program benefit", "buddy program\u2013benefit", "buddy program benefit for employees", "buddy program benefits for employees", "buddy program benefit for all employees", "buddy program benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("buddy program benefit.").must).toEqual(onlySql);
  expect(post("buddy  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
