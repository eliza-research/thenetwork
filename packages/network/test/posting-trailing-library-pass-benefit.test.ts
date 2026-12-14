import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["library pass benefit", "library pass benefit program", "library pass provided benefit", "library pass allowance benefit", "library pass stipend benefit", "library pass coverage benefit", "library pass perk benefit program", "library pass access benefit program", "library pass benefit provided", "employee library pass benefit", "library pass benefit program provided", "library pass benefits", "library pass benefit included", "library pass benefit package", "includes library pass benefit", "free library pass benefit", "library pass benefit-program", "library-pass benefit-program", "library pass benefit plan", "library pass benefit offered", "library pass benefits program", "library pass-benefit", "library-pass benefit", "library-pass-benefit", "library pass-benefit program", "library pass benefits package", "employee library pass benefits", "library pass benefits included", "library-pass benefits", "library pass benefits plan", "library pass benefits offered", "includes library pass benefits", "free library pass benefits", "a library pass benefit", "the library pass benefit", "(library pass benefit)", "library pass benefit?", "library pass benefit:", "library pass benefits program provided", "library\u2013pass benefit", "a library pass benefits", "the library pass benefits", "free library pass benefits program", "includes library pass benefit program", "free library pass benefit program", "library pass benefit available", "library pass benefits available", "employee library pass benefits program", "our library pass benefit", "with library pass benefit", "library pass\u2013benefit", "library pass benefit for employees", "library pass benefits for employees", "library pass benefit for all employees", "library pass benefits for all employees", "library pass benefit for staff", "library pass benefits for staff", "library pass benefits for all workers", "library pass benefit for all colleagues", "library pass benefits for all colleagues", "library pass benefit for all teammates", "library pass benefits for all teammates", "library pass benefit for all personnel", "library pass benefits for all personnel", "library pass benefits for all members", "library pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["library pass benefit for all staff", "library pass benefits for all staff", "library\u2014pass benefit", "library pass\u2014benefit", "library\u2014pass benefits", "library pass\u2014benefits", "library\u2013pass benefits", "library pass\u2013benefits", "library pass-benefits", "library-pass-benefits", "library pass-benefits program", "library-pass benefits program", "library-pass benefit program", "library-pass benefit plan", "library-pass benefits plan", "library pass benefit programs", "library pass benefits programs", "library pass benefits-program", "library\u2013pass benefit program", "library\u2014pass benefit program", "a library pass benefit program", "the library pass benefit program", "a library pass benefits program", "library\u2013pass\u2013benefit", "library\u2013pass\u2013benefits", "library\u2014pass\u2014benefit", "library pass benefit for team", "library pass benefits for team", "library pass benefit for the team", "library pass benefits for the team", "including library pass benefit", "including library pass benefits", "includes a library pass benefit", "includes the library pass benefit", "including a library pass benefit", "including the library pass benefit", "your library pass benefit", "library pass benefit packages", "library pass benefit plans", "library pass benefits packages", "library pass benefits plans", "library pass benefit for everyone", "library pass benefits for everyone", "library pass benefit for members", "library pass benefit for workers", "library\u2014pass\u2014benefits", "library pass benefit for team members", "library pass benefits for team members", "library pass benefit for colleagues", "library pass benefits for colleagues", "library pass benefit for teammates", "library pass benefits for teammates", "library pass benefits for workers", "library pass benefit for all workers", "library pass benefit for personnel", "library pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("library pass benefit.").must).toEqual(onlySql);
  expect(post("library  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
