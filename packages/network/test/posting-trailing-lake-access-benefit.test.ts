import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lake access benefit", "lake access benefit program", "lake access provided benefit", "lake access allowance benefit", "lake access stipend benefit", "lake access coverage benefit", "lake access perk benefit program", "lake access access benefit program", "lake access benefit provided", "employee lake access benefit", "lake access benefit program provided", "lake access benefits", "lake access benefit included", "lake access benefit package", "includes lake access benefit", "free lake access benefit", "lake access benefit-program", "lake-access benefit-program", "lake access benefit plan", "lake access benefit offered", "lake access benefits program", "lake access-benefit", "lake-access benefit", "lake-access-benefit", "lake access-benefit program", "lake access benefits package", "employee lake access benefits", "lake access benefits included", "lake-access benefits", "lake access benefits plan", "lake access benefits offered", "includes lake access benefits", "free lake access benefits", "a lake access benefit", "the lake access benefit", "(lake access benefit)", "lake access benefit?", "lake access benefit:", "lake access benefits program provided", "lake\u2013access benefit", "a lake access benefits", "the lake access benefits", "free lake access benefits program", "includes lake access benefit program", "including lake access benefit", "including lake access benefits", "includes a lake access benefit", "includes the lake access benefit", "including a lake access benefit", "including the lake access benefit", "your lake access benefit", "lake access benefit packages", "lake access benefit plans", "lake access benefits packages", "lake access benefits plans", "lake access benefit for everyone", "lake access benefits for everyone", "lake access benefit for members", "lake access benefit for workers", "lake\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free lake access benefit program", "lake access benefit available", "lake access benefits available", "employee lake access benefits program", "our lake access benefit", "with lake access benefit", "lake access\u2013benefit", "lake access benefit for employees", "lake access benefits for employees", "lake access benefit for all employees", "lake access benefits for all employees", "lake access benefit for staff", "lake access benefits for staff", "lake access benefit for all staff", "lake access benefits for all staff", "lake\u2014access benefit", "lake access\u2014benefit", "lake\u2014access benefits", "lake access\u2014benefits", "lake\u2013access benefits", "lake access\u2013benefits", "lake access-benefits", "lake-access-benefits", "lake access-benefits program", "lake-access benefits program", "lake-access benefit program", "lake-access benefit plan", "lake-access benefits plan", "lake access benefit programs", "lake access benefits programs", "lake access benefits-program", "lake\u2013access benefit program", "lake\u2014access benefit program", "a lake access benefit program", "the lake access benefit program", "a lake access benefits program", "lake\u2013access\u2013benefit", "lake\u2013access\u2013benefits", "lake\u2014access\u2014benefit", "lake access benefit for team", "lake access benefits for team", "lake access benefit for the team", "lake access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lake access benefit.").must).toEqual(onlySql);
  expect(post("lake  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
