import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["photography classes benefit", "photography classes benefit program", "photography classes provided benefit", "photography classes allowance benefit", "photography classes stipend benefit", "photography classes coverage benefit", "photography classes perk benefit program", "photography classes benefit provided", "employee photography classes benefit", "photography classes benefits", "photography classes benefit included", "photography classes benefit package", "includes photography classes benefit", "free photography classes benefit", "photography classes benefit-program", "photography-classes benefit-program", "photography classes benefit plan", "photography classes benefit offered", "photography classes benefits program", "photography classes-benefit", "photography-classes benefit", "photography-classes-benefit", "photography classes-benefit program", "photography classes benefits package", "employee photography classes benefits", "photography classes benefits included", "photography-classes benefits", "photography classes benefits plan", "photography classes benefits offered", "includes photography classes benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free photography classes benefits", "a photography classes benefit", "the photography classes benefit", "(photography classes benefit)", "photography classes benefit?", "photography classes benefit:", "photography\u2013classes benefit", "a photography classes benefits", "the photography classes benefits", "free photography classes benefit program", "photography classes benefit available", "photography classes benefits available", "our photography classes benefit", "with photography classes benefit", "photography classes\u2013benefit", "photography classes benefit for staff", "photography classes benefits for staff", "photography\u2014classes benefit", "photography classes\u2014benefit", "photography\u2014classes benefits", "photography classes\u2014benefits", "photography\u2013classes benefits", "photography classes\u2013benefits", "photography classes-benefits", "photography-classes-benefits", "photography classes-benefits program", "photography-classes benefits program", "photography classes benefit for all employees", "photography classes benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("photography classes benefit.").must).toEqual(onlySql);
  expect(post("photography  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
