import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coding club benefit", "coding club benefit program", "coding club provided benefit", "coding club allowance benefit", "coding club stipend benefit", "coding club coverage benefit", "coding club perk benefit program", "coding club access benefit program", "coding club benefit provided", "employee coding club benefit", "coding club benefit program provided", "coding club benefits", "coding club benefit included", "coding club benefit package", "includes coding club benefit", "free coding club benefit", "coding club benefit-program", "coding-club benefit-program", "coding club benefit plan", "coding club benefit offered", "coding club benefits program", "coding club-benefit", "coding-club benefit", "coding-club-benefit", "coding club-benefit program", "coding club benefits package", "employee coding club benefits", "coding club benefits included", "coding-club benefits", "coding club benefits plan", "coding club benefits offered", "includes coding club benefits", "free coding club benefits", "a coding club benefit", "the coding club benefit", "(coding club benefit)", "coding club benefit?", "coding club benefit:", "coding club benefits program provided", "coding\u2013club benefit", "a coding club benefits", "the coding club benefits", "free coding club benefits program", "includes coding club benefit program", "free coding club benefit program", "coding club benefit available", "coding club benefits available", "employee coding club benefits program", "our coding club benefit", "with coding club benefit", "coding club\u2013benefit", "coding club benefit for employees", "coding club benefits for employees", "coding club benefit for all employees", "coding club benefits for all employees", "coding club benefit for staff", "coding club benefits for staff", "coding club benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coding club benefits for all staff", "coding\u2014club benefit", "coding club\u2014benefit", "coding\u2014club benefits", "coding club\u2014benefits", "coding\u2013club benefits", "coding club\u2013benefits", "coding club-benefits", "coding-club-benefits", "coding club-benefits program", "coding-club benefits program", "coding-club benefit program", "coding-club benefit plan", "coding-club benefits plan", "coding club benefit programs", "coding club benefits programs", "coding club benefits-program", "coding\u2013club benefit program", "coding\u2014club benefit program", "a coding club benefit program", "the coding club benefit program", "a coding club benefits program", "coding\u2013club\u2013benefit", "coding\u2013club\u2013benefits", "coding\u2014club\u2014benefit", "coding club benefit for team", "coding club benefits for team", "coding club benefit for the team", "coding club benefits for the team", "including coding club benefit", "including coding club benefits", "includes a coding club benefit", "includes the coding club benefit", "including a coding club benefit", "including the coding club benefit", "your coding club benefit", "coding club benefit packages", "coding club benefit plans", "coding club benefits packages", "coding club benefits plans", "coding club benefit for everyone", "coding club benefits for everyone", "coding club benefit for members", "coding club benefit for workers", "coding\u2014club\u2014benefits", "coding club benefit for team members", "coding club benefits for team members", "coding club benefit for the team members", "coding club benefit for all team members", "coding club benefit for colleagues", "coding club benefits for colleagues", "coding club benefit for teammates", "coding club benefits for teammates", "coding club benefits for workers", "coding club benefit for all workers", "coding club benefit for personnel", "coding club benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coding club benefit.").must).toEqual(onlySql);
  expect(post("coding  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
