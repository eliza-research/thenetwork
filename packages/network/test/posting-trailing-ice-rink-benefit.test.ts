import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ice rink benefit", "ice rink benefit program", "ice rink provided benefit", "ice rink allowance benefit", "ice rink stipend benefit", "ice rink coverage benefit", "ice rink perk benefit program", "ice rink access benefit program", "ice rink benefit provided", "employee ice rink benefit", "ice rink benefit program provided", "ice rink benefits", "ice rink benefit included", "ice rink benefit package", "includes ice rink benefit", "free ice rink benefit", "ice rink benefit-program", "ice-rink benefit-program", "ice rink benefit plan", "ice rink benefit offered", "ice rink benefits program", "ice rink-benefit", "ice-rink benefit", "ice-rink-benefit", "ice rink-benefit program", "ice rink benefits package", "employee ice rink benefits", "ice rink benefits included", "ice-rink benefits", "ice rink benefits plan", "ice rink benefits offered", "includes ice rink benefits", "free ice rink benefits", "a ice rink benefit", "the ice rink benefit", "(ice rink benefit)", "ice rink benefit?", "ice rink benefit:", "ice rink benefits program provided", "ice\u2013rink benefit", "a ice rink benefits", "the ice rink benefits", "free ice rink benefits program", "includes ice rink benefit program", "free ice rink benefit program", "ice rink benefit available", "ice rink benefits available", "employee ice rink benefits program", "our ice rink benefit", "with ice rink benefit", "ice rink\u2013benefit", "ice rink benefit for employees", "ice rink benefits for employees", "ice rink benefit for all employees", "ice rink benefits for all employees", "ice rink benefit for staff", "ice rink benefits for staff", "ice rink benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ice rink benefits for all staff", "ice\u2014rink benefit", "ice rink\u2014benefit", "ice\u2014rink benefits", "ice rink\u2014benefits", "ice\u2013rink benefits", "ice rink\u2013benefits", "ice rink-benefits", "ice-rink-benefits", "ice rink-benefits program", "ice-rink benefits program", "ice-rink benefit program", "ice-rink benefit plan", "ice-rink benefits plan", "ice rink benefit programs", "ice rink benefits programs", "ice rink benefits-program", "ice\u2013rink benefit program", "ice\u2014rink benefit program", "a ice rink benefit program", "the ice rink benefit program", "a ice rink benefits program", "ice\u2013rink\u2013benefit", "ice\u2013rink\u2013benefits", "ice\u2014rink\u2014benefit", "ice rink benefit for team", "ice rink benefits for team", "ice rink benefit for the team", "ice rink benefits for the team", "including ice rink benefit", "including ice rink benefits", "includes a ice rink benefit", "includes the ice rink benefit", "including a ice rink benefit", "including the ice rink benefit", "your ice rink benefit", "ice rink benefit packages", "ice rink benefit plans", "ice rink benefits packages", "ice rink benefits plans", "ice rink benefit for everyone", "ice rink benefits for everyone", "ice rink benefit for members", "ice rink benefit for workers", "ice\u2014rink\u2014benefits", "ice rink benefit for team members", "ice rink benefits for team members", "ice rink benefit for the team members", "ice rink benefits for the team members", "ice rink benefit for all team members", "ice rink benefit for colleagues", "ice rink benefits for colleagues", "ice rink benefit for teammates", "ice rink benefits for teammates", "ice rink benefits for workers", "ice rink benefit for all workers", "ice rink benefit for personnel", "ice rink benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ice rink benefit.").must).toEqual(onlySql);
  expect(post("ice  rink benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
