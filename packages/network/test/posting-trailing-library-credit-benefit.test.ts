import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["library credit benefit", "library credit benefit program", "library credit provided benefit", "library credit allowance benefit", "library credit stipend benefit", "library credit coverage benefit", "library credit perk benefit program", "library credit access benefit program", "library credit benefit provided", "employee library credit benefit", "library credit benefit program provided", "library credit benefits", "library credit benefit included", "library credit benefit package", "includes library credit benefit", "free library credit benefit", "library credit benefit-program", "library-credit benefit-program", "library credit benefit plan", "library credit benefit offered", "library credit benefits program", "library credit-benefit", "library-credit benefit", "library-credit-benefit", "library credit-benefit program", "library credit benefits package", "employee library credit benefits", "library credit benefits included", "library-credit benefits", "library credit benefits plan", "library credit benefits offered", "includes library credit benefits", "free library credit benefits", "a library credit benefit", "the library credit benefit", "(library credit benefit)", "library credit benefit?", "library credit benefit:", "library credit benefits program provided", "library\u2013credit benefit", "a library credit benefits", "the library credit benefits", "free library credit benefits program", "includes library credit benefit program", "free library credit benefit program", "library credit benefit available", "library credit benefits available", "employee library credit benefits program", "our library credit benefit", "with library credit benefit", "library credit\u2013benefit", "library credit benefit for employees", "library credit benefits for employees", "library credit benefit for all employees", "library credit benefit for staff", "library credit benefits for staff", "library credit benefit for all staff", "library credit benefits for all staff", "library\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["library credit\u2014benefit", "library\u2014credit benefits", "library credit\u2014benefits", "library\u2013credit benefits", "library credit\u2013benefits", "library credit-benefits", "library-credit-benefits", "library credit-benefits program", "library-credit benefits program", "library credit benefits for all employees", "library-credit benefit program", "library-credit benefit plan", "library-credit benefits plan", "library credit benefit programs", "library credit benefits programs", "library credit benefits-program", "library\u2013credit benefit program", "library\u2014credit benefit program", "a library credit benefit program", "the library credit benefit program", "a library credit benefits program", "library\u2013credit\u2013benefit", "library\u2013credit\u2013benefits", "library\u2014credit\u2014benefit", "library credit benefit for team", "library credit benefits for team", "library credit benefit for the team", "library credit benefits for the team", "including library credit benefit", "including library credit benefits", "includes a library credit benefit", "includes the library credit benefit", "including a library credit benefit", "including the library credit benefit", "your library credit benefit", "library credit benefit packages", "library credit benefit plans", "library credit benefits packages", "library credit benefits plans", "library credit benefit for everyone", "library credit benefits for everyone", "library credit benefit for members", "library credit benefit for workers", "library\u2014credit\u2014benefits", "library credit benefit for team members", "library credit benefits for team members", "library credit benefit for colleagues", "library credit benefits for colleagues", "library credit benefit for teammates", "library credit benefits for teammates", "library credit benefits for workers", "library credit benefit for all workers", "library credit benefit for personnel", "library credit benefits for personnel", "library credit benefits for all workers", "library credit benefit for all teammates", "library credit benefit for all personnel", "library credit benefits for all members", "library credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("library credit benefit.").must).toEqual(onlySql);
  expect(post("library  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
