import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gallery access benefit", "gallery access benefit program", "gallery access provided benefit", "gallery access allowance benefit", "gallery access stipend benefit", "gallery access coverage benefit", "gallery access perk benefit program", "gallery access access benefit program", "gallery access benefit provided", "employee gallery access benefit", "gallery access benefit program provided", "gallery access benefits", "gallery access benefit included", "gallery access benefit package", "includes gallery access benefit", "free gallery access benefit", "gallery access benefit-program", "gallery-access benefit-program", "gallery access benefit plan", "gallery access benefit offered", "gallery access benefits program", "gallery access-benefit", "gallery-access benefit", "gallery-access-benefit", "gallery access-benefit program", "gallery access benefits package", "employee gallery access benefits", "gallery access benefits included", "gallery-access benefits", "gallery access benefits plan", "gallery access benefits offered", "includes gallery access benefits", "free gallery access benefits", "a gallery access benefit", "the gallery access benefit", "(gallery access benefit)", "gallery access benefit?", "gallery access benefit:", "gallery access benefits program provided", "gallery\u2013access benefit", "a gallery access benefits", "the gallery access benefits", "free gallery access benefits program", "includes gallery access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free gallery access benefit program", "gallery access benefit available", "gallery access benefits available", "employee gallery access benefits program", "our gallery access benefit", "with gallery access benefit", "gallery access\u2013benefit", "gallery access benefit for employees", "gallery access benefits for employees", "gallery access benefit for all employees", "gallery access benefit for staff", "gallery access benefits for staff", "gallery access benefit for all staff", "gallery access benefits for all staff", "gallery\u2014access benefit", "gallery access\u2014benefit", "gallery\u2014access benefits", "gallery access\u2014benefits", "gallery\u2013access benefits", "gallery access\u2013benefits", "gallery access-benefits", "gallery-access-benefits", "gallery access-benefits program", "gallery-access benefits program", "gallery access benefits for all employees", "gallery-access benefit program", "gallery-access benefit plan", "gallery-access benefits plan", "gallery access benefit programs", "gallery access benefits programs", "gallery access benefits-program", "gallery\u2013access benefit program", "gallery\u2014access benefit program", "a gallery access benefit program", "the gallery access benefit program", "a gallery access benefits program", "gallery\u2013access\u2013benefit", "gallery\u2013access\u2013benefits", "gallery\u2014access\u2014benefit", "gallery access benefit for team", "gallery access benefits for team", "gallery access benefit for the team", "gallery access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gallery access benefit.").must).toEqual(onlySql);
  expect(post("gallery  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
