import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["park access benefit", "park access benefit program", "park access provided benefit", "park access allowance benefit", "park access stipend benefit", "park access coverage benefit", "park access perk benefit program", "park access access benefit program", "park access benefit provided", "employee park access benefit", "park access benefit program provided", "park access benefits", "park access benefit included", "park access benefit package", "includes park access benefit", "free park access benefit", "park access benefit-program", "park-access benefit-program", "park access benefit plan", "park access benefit offered", "park access benefits program", "park access-benefit", "park-access benefit", "park-access-benefit", "park access-benefit program", "park access benefits package", "employee park access benefits", "park access benefits included", "park-access benefits", "park access benefits plan", "park access benefits offered", "includes park access benefits", "free park access benefits", "a park access benefit", "the park access benefit", "(park access benefit)", "park access benefit?", "park access benefit:", "park access benefits program provided", "park\u2013access benefit", "a park access benefits", "the park access benefits", "free park access benefits program", "includes park access benefit program", "including park access benefit", "including park access benefits", "includes a park access benefit", "includes the park access benefit", "including a park access benefit", "including the park access benefit", "your park access benefit", "park access benefit packages", "park access benefit plans", "park access benefits packages", "park access benefits plans", "park access benefit for everyone", "park access benefits for everyone", "park access benefit for members", "park access benefit for workers", "park\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free park access benefit program", "park access benefit available", "park access benefits available", "employee park access benefits program", "our park access benefit", "with park access benefit", "park access\u2013benefit", "park access benefit for employees", "park access benefits for employees", "park access benefit for all employees", "park access benefits for all employees", "park access benefit for staff", "park access benefits for staff", "park access benefit for all staff", "park access benefits for all staff", "park\u2014access benefit", "park access\u2014benefit", "park\u2014access benefits", "park access\u2014benefits", "park\u2013access benefits", "park access\u2013benefits", "park access-benefits", "park-access-benefits", "park access-benefits program", "park-access benefits program", "park-access benefit program", "park-access benefit plan", "park-access benefits plan", "park access benefit programs", "park access benefits programs", "park access benefits-program", "park\u2013access benefit program", "park\u2014access benefit program", "a park access benefit program", "the park access benefit program", "a park access benefits program", "park\u2013access\u2013benefit", "park\u2013access\u2013benefits", "park\u2014access\u2014benefit", "park access benefit for team", "park access benefits for team", "park access benefit for the team", "park access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("park access benefit.").must).toEqual(onlySql);
  expect(post("park  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
