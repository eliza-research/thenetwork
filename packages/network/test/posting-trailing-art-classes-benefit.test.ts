import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["art classes benefit", "art classes benefit program", "art classes provided benefit", "art classes allowance benefit", "art classes stipend benefit", "art classes coverage benefit", "art classes perk benefit program", "art classes access benefit program", "art classes benefit provided", "employee art classes benefit", "art classes benefit program provided", "art classes benefits", "art classes benefit included", "art classes benefit package", "includes art classes benefit", "free art classes benefit", "art classes benefit-program", "art-classes benefit-program", "art classes benefit plan", "art classes benefit offered", "art classes benefits program", "art classes-benefit", "art-classes benefit", "art-classes-benefit", "art classes-benefit program", "art classes benefits package", "employee art classes benefits", "art classes benefits included", "art-classes benefits", "art classes benefits plan", "art classes benefits offered", "includes art classes benefits", "free art classes benefits", "a art classes benefit", "the art classes benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(art classes benefit)", "art classes benefit?", "art classes benefit:", "art classes benefits program provided", "art\u2013classes benefit", "a art classes benefits", "the art classes benefits", "free art classes benefits program", "includes art classes benefit program", "free art classes benefit program", "art classes benefit available", "art classes benefits available", "employee art classes benefits program", "our art classes benefit", "with art classes benefit", "art classes\u2013benefit", "art classes benefit for employees", "art classes benefits for employees", "art classes benefit for all employees", "art classes benefits for all employees", "art classes benefit for staff", "art classes benefits for staff", "art classes benefit for all staff", "art classes benefits for all staff", "art\u2014classes benefit", "art classes\u2014benefit", "art\u2014classes benefits", "art classes\u2014benefits", "art\u2013classes benefits", "art classes\u2013benefits", "art classes-benefits", "art-classes-benefits", "art classes-benefits program", "art-classes benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("art classes benefit.").must).toEqual(onlySql);
  expect(post("art  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
