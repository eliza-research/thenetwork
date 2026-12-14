import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beach access benefit", "beach access benefit program", "beach access provided benefit", "beach access allowance benefit", "beach access stipend benefit", "beach access coverage benefit", "beach access perk benefit program", "beach access access benefit program", "beach access benefit provided", "employee beach access benefit", "beach access benefit program provided", "beach access benefits", "beach access benefit included", "beach access benefit package", "includes beach access benefit", "free beach access benefit", "beach access benefit-program", "beach-access benefit-program", "beach access benefit plan", "beach access benefit offered", "beach access benefits program", "beach access-benefit", "beach-access benefit", "beach-access-benefit", "beach access-benefit program", "beach access benefits package", "employee beach access benefits", "beach access benefits included", "beach-access benefits", "beach access benefits plan", "beach access benefits offered", "includes beach access benefits", "free beach access benefits", "a beach access benefit", "the beach access benefit", "(beach access benefit)", "beach access benefit?", "beach access benefit:", "beach access benefits program provided", "beach\u2013access benefit", "a beach access benefits", "the beach access benefits", "free beach access benefits program", "includes beach access benefit program", "including beach access benefit", "including beach access benefits", "includes a beach access benefit", "includes the beach access benefit", "including a beach access benefit", "including the beach access benefit", "your beach access benefit", "beach access benefit packages", "beach access benefit plans", "beach access benefits packages", "beach access benefits plans", "beach access benefit for everyone", "beach access benefits for everyone", "beach access benefit for members", "beach access benefit for workers", "beach\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free beach access benefit program", "beach access benefit available", "beach access benefits available", "employee beach access benefits program", "our beach access benefit", "with beach access benefit", "beach access\u2013benefit", "beach access benefit for employees", "beach access benefits for employees", "beach access benefit for all employees", "beach access benefits for all employees", "beach access benefit for staff", "beach access benefits for staff", "beach access benefit for all staff", "beach access benefits for all staff", "beach\u2014access benefit", "beach access\u2014benefit", "beach\u2014access benefits", "beach access\u2014benefits", "beach\u2013access benefits", "beach access\u2013benefits", "beach access-benefits", "beach-access-benefits", "beach access-benefits program", "beach-access benefits program", "beach-access benefit program", "beach-access benefit plan", "beach-access benefits plan", "beach access benefit programs", "beach access benefits programs", "beach access benefits-program", "beach\u2013access benefit program", "beach\u2014access benefit program", "a beach access benefit program", "the beach access benefit program", "a beach access benefits program", "beach\u2013access\u2013benefit", "beach\u2013access\u2013benefits", "beach\u2014access\u2014benefit", "beach access benefit for team", "beach access benefits for team", "beach access benefit for the team", "beach access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("beach access benefit.").must).toEqual(onlySql);
  expect(post("beach  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
