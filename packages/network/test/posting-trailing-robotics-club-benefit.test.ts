import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["robotics club benefit", "robotics club benefit program", "robotics club provided benefit", "robotics club allowance benefit", "robotics club stipend benefit", "robotics club coverage benefit", "robotics club perk benefit program", "robotics club access benefit program", "robotics club benefit provided", "employee robotics club benefit", "robotics club benefit program provided", "robotics club benefits", "robotics club benefit included", "robotics club benefit package", "includes robotics club benefit", "free robotics club benefit", "robotics club benefit-program", "robotics-club benefit-program", "robotics club benefit plan", "robotics club benefit offered", "robotics club benefits program", "robotics club-benefit", "robotics-club benefit", "robotics-club-benefit", "robotics club-benefit program", "robotics club benefits package", "employee robotics club benefits", "robotics club benefits included", "robotics-club benefits", "robotics club benefits plan", "robotics club benefits offered", "includes robotics club benefits", "free robotics club benefits", "a robotics club benefit", "the robotics club benefit", "(robotics club benefit)", "robotics club benefit?", "robotics club benefit:", "robotics club benefits program provided", "robotics\u2013club benefit", "a robotics club benefits", "the robotics club benefits", "free robotics club benefits program", "includes robotics club benefit program", "free robotics club benefit program", "robotics club benefit available", "robotics club benefits available", "employee robotics club benefits program", "our robotics club benefit", "with robotics club benefit", "robotics club\u2013benefit", "robotics club benefit for employees", "robotics club benefits for employees", "robotics club benefit for all employees", "robotics club benefits for all employees", "robotics club benefit for staff", "robotics club benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["robotics club benefit for all staff", "robotics club benefits for all staff", "robotics\u2014club benefit", "robotics club\u2014benefit", "robotics\u2014club benefits", "robotics club\u2014benefits", "robotics\u2013club benefits", "robotics club\u2013benefits", "robotics club-benefits", "robotics-club-benefits", "robotics club-benefits program", "robotics-club benefits program", "robotics-club benefit program", "robotics-club benefit plan", "robotics-club benefits plan", "robotics club benefit programs", "robotics club benefits programs", "robotics club benefits-program", "robotics\u2013club benefit program", "robotics\u2014club benefit program", "a robotics club benefit program", "the robotics club benefit program", "a robotics club benefits program", "robotics\u2013club\u2013benefit", "robotics\u2013club\u2013benefits", "robotics\u2014club\u2014benefit", "robotics club benefit for team", "robotics club benefits for team", "robotics club benefit for the team", "robotics club benefits for the team", "including robotics club benefit", "including robotics club benefits", "includes a robotics club benefit", "includes the robotics club benefit", "including a robotics club benefit", "including the robotics club benefit", "your robotics club benefit", "robotics club benefit packages", "robotics club benefit plans", "robotics club benefits packages", "robotics club benefits plans", "robotics club benefit for everyone", "robotics club benefits for everyone", "robotics club benefit for members", "robotics club benefit for workers", "robotics\u2014club\u2014benefits", "robotics club benefit for team members", "robotics club benefits for team members", "robotics club benefit for colleagues", "robotics club benefits for colleagues", "robotics club benefit for teammates", "robotics club benefits for teammates", "robotics club benefits for workers", "robotics club benefit for all workers", "robotics club benefit for personnel", "robotics club benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("robotics club benefit.").must).toEqual(onlySql);
  expect(post("robotics  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
