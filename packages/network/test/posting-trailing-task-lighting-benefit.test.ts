import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["task lighting benefit", "task lighting benefit program", "task lighting provided benefit", "task lighting allowance benefit", "task lighting stipend benefit", "task lighting coverage benefit", "task lighting perk benefit program", "task lighting access benefit program", "task lighting benefit provided", "employee task lighting benefit", "task lighting benefit program provided", "task lighting benefits", "task lighting benefit included", "task lighting benefit package", "includes task lighting benefit", "free task lighting benefit", "task lighting benefit-program", "task-lighting benefit-program", "task lighting benefit plan", "task lighting benefit offered", "task lighting benefits program", "task lighting-benefit", "task-lighting benefit", "task-lighting-benefit", "task lighting-benefit program", "task lighting benefits package", "employee task lighting benefits", "task lighting benefits included", "task-lighting benefits", "task lighting benefits plan", "task lighting benefits offered", "includes task lighting benefits", "free task lighting benefits", "a task lighting benefit", "the task lighting benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(task lighting benefit)", "task lighting benefit?", "task lighting benefit:", "task lighting benefits program provided", "task\u2013lighting benefit", "a task lighting benefits", "the task lighting benefits", "free task lighting benefits program", "includes task lighting benefit program", "free task lighting benefit program", "task lighting benefit available", "task lighting benefits available", "employee task lighting benefits program", "our task lighting benefit", "with task lighting benefit", "task lighting\u2013benefit", "task lighting benefit for employees", "task lighting benefits for employees", "task lighting benefit for all employees", "task lighting benefits for all employees", "task lighting benefit for staff", "task lighting benefits for staff", "task lighting benefit for all staff", "task lighting benefits for all staff", "task\u2014lighting benefit", "task lighting\u2014benefit", "task\u2014lighting benefits", "task lighting\u2014benefits", "task\u2013lighting benefits", "task lighting\u2013benefits", "task lighting-benefits", "task-lighting-benefits", "task lighting-benefits program", "task-lighting benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("task lighting benefit.").must).toEqual(onlySql);
  expect(post("task  lighting benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
