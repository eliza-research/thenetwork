import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["group training benefit", "group training benefit program", "group training provided benefit", "group training allowance benefit", "group training stipend benefit", "group training coverage benefit", "group training perk benefit program", "group training access benefit program", "group training benefit provided", "employee group training benefit", "group training benefit program provided", "group training benefits", "group training benefit included", "group training benefit package", "includes group training benefit", "free group training benefit", "group training benefit-program", "group-training benefit-program", "group training benefit plan", "group training benefit offered", "group training benefits program", "group training-benefit", "group-training benefit", "group-training-benefit", "group training-benefit program", "group training benefits package", "employee group training benefits", "group training benefits included", "group-training benefits", "group training benefits plan", "group training benefits offered", "includes group training benefits", "free group training benefits", "a group training benefit", "the group training benefit", "(group training benefit)", "group training benefit?", "group training benefit:", "group training benefits program provided", "group\u2013training benefit", "a group training benefits", "the group training benefits", "free group training benefits program", "includes group training benefit program", "including group training benefit", "including group training benefits", "includes a group training benefit", "includes the group training benefit", "including a group training benefit", "including the group training benefit", "your group training benefit", "group training benefit packages", "group training benefit plans", "group training benefits packages", "group training benefits plans", "group training benefit for everyone", "group training benefits for everyone", "group training benefit for members", "group training benefit for workers", "group\u2014training\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free group training benefit program", "group training benefit available", "group training benefits available", "employee group training benefits program", "our group training benefit", "with group training benefit", "group training\u2013benefit", "group training benefit for employees", "group training benefits for employees", "group training benefit for all employees", "group training benefit for staff", "group training benefits for staff", "group training benefit for all staff", "group training benefits for all staff", "group\u2014training benefit", "group training\u2014benefit", "group\u2014training benefits", "group training\u2014benefits", "group\u2013training benefits", "group training\u2013benefits", "group training-benefits", "group-training-benefits", "group training-benefits program", "group-training benefits program", "group training benefits for all employees", "group-training benefit program", "group-training benefit plan", "group-training benefits plan", "group training benefit programs", "group training benefits programs", "group training benefits-program", "group\u2013training benefit program", "group\u2014training benefit program", "a group training benefit program", "the group training benefit program", "a group training benefits program", "group\u2013training\u2013benefit", "group\u2013training\u2013benefits", "group\u2014training\u2014benefit", "group training benefit for team", "group training benefits for team", "group training benefit for the team", "group training benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("group training benefit.").must).toEqual(onlySql);
  expect(post("group  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
