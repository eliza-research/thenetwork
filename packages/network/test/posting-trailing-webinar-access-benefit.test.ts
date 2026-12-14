import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["webinar access benefit", "webinar access benefit program", "webinar access provided benefit", "webinar access allowance benefit", "webinar access stipend benefit", "webinar access coverage benefit", "webinar access perk benefit program", "webinar access access benefit program", "webinar access benefit provided", "employee webinar access benefit", "webinar access benefit program provided", "webinar access benefits", "webinar access benefit included", "webinar access benefit package", "includes webinar access benefit", "free webinar access benefit", "webinar access benefit-program", "webinar-access benefit-program", "webinar access benefit plan", "webinar access benefit offered", "webinar access benefits program", "webinar access-benefit", "webinar-access benefit", "webinar-access-benefit", "webinar access-benefit program", "webinar access benefits package", "employee webinar access benefits", "webinar access benefits included", "webinar-access benefits", "webinar access benefits plan", "webinar access benefits offered", "includes webinar access benefits", "free webinar access benefits", "a webinar access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the webinar access benefit", "(webinar access benefit)", "webinar access benefit?", "webinar access benefit:", "webinar access benefits program provided", "webinar\u2013access benefit", "a webinar access benefits", "the webinar access benefits", "free webinar access benefits program", "includes webinar access benefit program", "free webinar access benefit program", "webinar access benefit available", "webinar access benefits available", "employee webinar access benefits program", "our webinar access benefit", "with webinar access benefit", "webinar access\u2013benefit", "webinar access benefit for employees", "webinar access benefits for employees", "webinar access benefit for all employees", "webinar access benefit for staff", "webinar access benefits for staff", "webinar access benefit for all staff", "webinar access benefits for all staff", "webinar\u2014access benefit", "webinar access\u2014benefit", "webinar\u2014access benefits", "webinar access\u2014benefits", "webinar\u2013access benefits", "webinar access\u2013benefits", "webinar access-benefits", "webinar-access-benefits", "webinar access-benefits program", "webinar-access benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("webinar access benefit.").must).toEqual(onlySql);
  expect(post("webinar  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
