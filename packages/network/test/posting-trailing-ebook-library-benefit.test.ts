import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ebook library benefit", "ebook library benefit program", "ebook library provided benefit", "ebook library allowance benefit", "ebook library stipend benefit", "ebook library coverage benefit", "ebook library perk benefit program", "ebook library access benefit program", "ebook library benefit provided", "employee ebook library benefit", "ebook library benefit program provided", "ebook library benefits", "ebook library benefit included", "ebook library benefit package", "includes ebook library benefit", "free ebook library benefit", "ebook library benefit-program", "ebook-library benefit-program", "ebook library benefit plan", "ebook library benefit offered", "ebook library benefits program", "ebook library-benefit", "ebook-library benefit", "ebook-library-benefit", "ebook library-benefit program", "ebook library benefits package", "employee ebook library benefits", "ebook library benefits included", "ebook-library benefits", "ebook library benefits plan", "ebook library benefits offered", "includes ebook library benefits", "free ebook library benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a ebook library benefit", "the ebook library benefit", "(ebook library benefit)", "ebook library benefit?", "ebook library benefit:", "ebook library benefits program provided", "ebook\u2013library benefit", "a ebook library benefits", "the ebook library benefits", "free ebook library benefits program", "includes ebook library benefit program", "free ebook library benefit program", "ebook library benefit available", "ebook library benefits available", "employee ebook library benefits program", "our ebook library benefit", "with ebook library benefit", "ebook library\u2013benefit", "ebook library benefit for employees", "ebook library benefits for employees", "ebook library benefit for all employees", "ebook library benefits for all employees", "ebook library benefit for staff", "ebook library benefits for staff", "ebook library benefit for all staff", "ebook library benefits for all staff", "ebook\u2014library benefit", "ebook library\u2014benefit", "ebook\u2014library benefits", "ebook library\u2014benefits", "ebook\u2013library benefits", "ebook library\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ebook library benefit.").must).toEqual(onlySql);
  expect(post("ebook  library benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
