import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stress coaching benefit", "stress coaching benefit program", "stress coaching provided benefit", "stress coaching allowance benefit", "stress coaching stipend benefit", "stress coaching coverage benefit", "stress coaching perk benefit program", "stress coaching access benefit program", "stress coaching benefit provided", "employee stress coaching benefit", "stress coaching benefit program provided", "stress coaching benefits", "stress coaching benefit included", "stress coaching benefit package", "includes stress coaching benefit", "free stress coaching benefit", "stress coaching benefit-program", "stress-coaching benefit-program", "stress coaching benefit plan", "stress coaching benefit offered", "stress coaching benefits program", "stress coaching-benefit", "stress-coaching benefit", "stress-coaching-benefit", "stress coaching-benefit program", "stress coaching benefits package", "employee stress coaching benefits", "stress coaching benefits included", "stress-coaching benefits", "stress coaching benefits plan", "stress coaching benefits offered", "includes stress coaching benefits", "free stress coaching benefits", "a stress coaching benefit", "the stress coaching benefit", "(stress coaching benefit)", "stress coaching benefit?", "stress coaching benefit:", "stress\u2013coaching benefit", "a stress coaching benefits", "the stress coaching benefits", "free stress coaching benefits program", "includes stress coaching benefit program", "including stress coaching benefit", "including stress coaching benefits", "includes a stress coaching benefit", "includes the stress coaching benefit", "including a stress coaching benefit", "including the stress coaching benefit", "your stress coaching benefit", "stress coaching benefit packages", "stress coaching benefit plans", "stress coaching benefits packages", "stress coaching benefits plans", "stress coaching benefit for everyone", "stress coaching benefits for everyone", "stress coaching benefit for members", "stress coaching benefit for workers", "stress\u2014coaching\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free stress coaching benefit program", "stress coaching benefit available", "stress coaching benefits available", "our stress coaching benefit", "with stress coaching benefit", "stress coaching\u2013benefit", "stress coaching benefit for employees", "stress coaching benefits for employees", "stress coaching benefit for staff", "stress coaching benefits for staff", "stress coaching benefit for all staff", "stress coaching benefits for all staff", "stress\u2014coaching benefit", "stress coaching\u2014benefit", "stress\u2014coaching benefits", "stress coaching\u2014benefits", "stress\u2013coaching benefits", "stress coaching\u2013benefits", "stress coaching-benefits", "stress-coaching-benefits", "stress coaching-benefits program", "stress-coaching benefits program", "stress coaching benefit for all employees", "stress coaching benefits for all employees", "stress-coaching benefit program", "stress-coaching benefit plan", "stress-coaching benefits plan", "stress coaching benefit programs", "stress coaching benefits programs", "stress coaching benefits-program", "stress\u2013coaching benefit program", "stress\u2014coaching benefit program", "a stress coaching benefit program", "the stress coaching benefit program", "a stress coaching benefits program", "stress\u2013coaching\u2013benefit", "stress\u2013coaching\u2013benefits", "stress\u2014coaching\u2014benefit", "stress coaching benefit for team", "stress coaching benefits for team", "stress coaching benefit for the team", "stress coaching benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stress coaching benefit.").must).toEqual(onlySql);
  expect(post("stress  coaching benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
