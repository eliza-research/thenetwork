import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["library access benefit", "library access benefit program", "library access provided benefit", "library access allowance benefit", "library access stipend benefit", "library access coverage benefit", "library access perk benefit program", "library access access benefit program", "library access benefit provided", "employee library access benefit", "library access benefit program provided", "library access benefits", "library access benefit included", "library access benefit package", "includes library access benefit", "free library access benefit", "library access benefit-program", "library-access benefit-program", "library access benefit plan", "library access benefit offered", "library access benefits program", "library access-benefit", "library-access benefit", "library-access-benefit", "library access-benefit program", "library access benefits package", "employee library access benefits", "library access benefits included", "library-access benefits", "library access benefits plan", "library access benefits offered", "includes library access benefits", "free library access benefits", "a library access benefit", "the library access benefit", "(library access benefit)", "library access benefit?", "library access benefit:", "library access benefits program provided", "library\u2013access benefit", "a library access benefits", "the library access benefits", "free library access benefits program", "includes library access benefit program", "library access benefit for team members", "library access benefits for team members", "library access benefit for colleagues", "library access benefits for colleagues", "library access benefit for teammates", "library access benefits for teammates", "library access benefit for workers", "library access benefits for workers", "library access benefit for all workers", "library access benefit for personnel", "library access benefits for personnel", "including library access benefit", "including library access benefits", "includes a library access benefit", "includes the library access benefit", "library access benefit packages", "library access benefits packages", "library access benefit for everyone", "library access benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free library access benefit program", "library access benefit available", "library access benefits available", "employee library access benefits program", "our library access benefit", "with library access benefit", "library access\u2013benefit", "library access benefit for employees", "library access benefits for employees", "library access benefit for all employees", "library access benefit for staff", "library access benefits for staff", "library access benefit for all staff", "library access benefits for all staff", "library\u2014access benefit", "library access\u2014benefit", "library\u2014access benefits", "library access\u2014benefits", "library\u2013access benefits", "library access\u2013benefits", "library access-benefits", "library-access-benefits", "library access-benefits program", "library-access benefits program", "library access benefits for all employees", "library-access benefit program", "library-access benefit plan", "library-access benefits plan", "library access benefit programs", "library access benefits programs", "library access benefits-program", "library\u2013access benefit program", "library\u2014access benefit program", "a library access benefit program", "the library access benefit program", "a library access benefits program", "library\u2013access\u2013benefit", "library\u2013access\u2013benefits", "library\u2014access\u2014benefit", "library access benefit for team", "library access benefits for team", "library access benefit for the team", "library access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("library access benefit.").must).toEqual(onlySql);
  expect(post("library  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
