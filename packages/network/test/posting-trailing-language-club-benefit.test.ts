import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["language club benefit", "language club benefit program", "language club provided benefit", "language club allowance benefit", "language club stipend benefit", "language club coverage benefit", "language club perk benefit program", "language club access benefit program", "language club benefit provided", "employee language club benefit", "language club benefit program provided", "language club benefits", "language club benefit included", "language club benefit package", "includes language club benefit", "free language club benefit", "language club benefit-program", "language-club benefit-program", "language club benefit plan", "language club benefit offered", "language club benefits program", "language club-benefit", "language-club benefit", "language-club-benefit", "language club-benefit program", "language club benefits package", "employee language club benefits", "language club benefits included", "language-club benefits", "language club benefits plan", "language club benefits offered", "includes language club benefits", "free language club benefits", "a language club benefit", "the language club benefit", "(language club benefit)", "language club benefit?", "language club benefit:", "language club benefits program provided", "language\u2013club benefit", "a language club benefits", "the language club benefits", "free language club benefits program", "includes language club benefit program", "free language club benefit program", "language club benefit available", "language club benefits available", "employee language club benefits program", "our language club benefit", "with language club benefit", "language club\u2013benefit", "language club benefit for employees", "language club benefits for employees", "language club benefit for all employees", "language club benefits for all employees", "language club benefit for staff", "language club benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["language club benefit for all staff", "language club benefits for all staff", "language\u2014club benefit", "language club\u2014benefit", "language\u2014club benefits", "language club\u2014benefits", "language\u2013club benefits", "language club\u2013benefits", "language club-benefits", "language-club-benefits", "language club-benefits program", "language-club benefits program", "language-club benefit program", "language-club benefit plan", "language-club benefits plan", "language club benefit programs", "language club benefits programs", "language club benefits-program", "language\u2013club benefit program", "language\u2014club benefit program", "a language club benefit program", "the language club benefit program", "a language club benefits program", "language\u2013club\u2013benefit", "language\u2013club\u2013benefits", "language\u2014club\u2014benefit", "language club benefit for team", "language club benefits for team", "language club benefit for the team", "language club benefits for the team", "including language club benefit", "including language club benefits", "includes a language club benefit", "includes the language club benefit", "including a language club benefit", "including the language club benefit", "your language club benefit", "language club benefit packages", "language club benefit plans", "language club benefits packages", "language club benefits plans", "language club benefit for everyone", "language club benefits for everyone", "language club benefit for members", "language club benefit for workers", "language\u2014club\u2014benefits", "language club benefit for team members", "language club benefits for team members", "language club benefit for colleagues", "language club benefits for colleagues", "language club benefit for teammates", "language club benefits for teammates", "language club benefits for workers", "language club benefit for all workers", "language club benefit for personnel", "language club benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("language club benefit.").must).toEqual(onlySql);
  expect(post("language  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
