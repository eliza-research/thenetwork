import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["camping gear benefit", "camping gear benefit program", "camping gear provided benefit", "camping gear allowance benefit", "camping gear stipend benefit", "camping gear coverage benefit", "camping gear perk benefit program", "camping gear access benefit program", "camping gear benefit provided", "employee camping gear benefit", "camping gear benefit program provided", "camping gear benefits", "camping gear benefit included", "camping gear benefit package", "includes camping gear benefit", "free camping gear benefit", "camping gear benefit-program", "camping-gear benefit-program", "camping gear benefit plan", "camping gear benefit offered", "camping gear benefits program", "camping gear-benefit", "camping-gear benefit", "camping-gear-benefit", "camping gear-benefit program", "camping gear benefits package", "employee camping gear benefits", "camping gear benefits included", "camping-gear benefits", "camping gear benefits plan", "camping gear benefits offered", "includes camping gear benefits", "free camping gear benefits", "a camping gear benefit", "the camping gear benefit", "(camping gear benefit)", "camping gear benefit?", "camping gear benefit:", "camping gear benefits program provided", "camping\u2013gear benefit", "a camping gear benefits", "the camping gear benefits", "free camping gear benefits program", "includes camping gear benefit program", "free camping gear benefit program", "camping gear benefit available", "camping gear benefits available", "employee camping gear benefits program", "our camping gear benefit", "with camping gear benefit", "camping gear\u2013benefit", "camping gear benefit for employees", "camping gear benefits for employees", "camping gear benefit for all employees", "camping gear benefits for all employees", "camping gear benefit for staff", "camping gear benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["camping gear benefit for all staff", "camping gear benefits for all staff", "camping\u2014gear benefit", "camping gear\u2014benefit", "camping\u2014gear benefits", "camping gear\u2014benefits", "camping\u2013gear benefits", "camping gear\u2013benefits", "camping gear-benefits", "camping-gear-benefits", "camping gear-benefits program", "camping-gear benefits program", "camping-gear benefit program", "camping-gear benefit plan", "camping-gear benefits plan", "camping gear benefit programs", "camping gear benefits programs", "camping gear benefits-program", "camping\u2013gear benefit program", "camping\u2014gear benefit program", "a camping gear benefit program", "the camping gear benefit program", "a camping gear benefits program", "camping\u2013gear\u2013benefit", "camping\u2013gear\u2013benefits", "camping\u2014gear\u2014benefit", "camping gear benefit for team", "camping gear benefits for team", "camping gear benefit for the team", "camping gear benefits for the team", "including camping gear benefit", "including camping gear benefits", "includes a camping gear benefit", "includes the camping gear benefit", "including a camping gear benefit", "including the camping gear benefit", "your camping gear benefit", "camping gear benefit packages", "camping gear benefit plans", "camping gear benefits packages", "camping gear benefits plans", "camping gear benefit for everyone", "camping gear benefits for everyone", "camping gear benefit for members", "camping gear benefit for workers", "camping\u2014gear\u2014benefits", "camping gear benefit for team members", "camping gear benefits for team members", "camping gear benefit for colleagues", "camping gear benefits for colleagues", "camping gear benefit for teammates", "camping gear benefits for teammates", "camping gear benefits for workers", "camping gear benefit for all workers", "camping gear benefit for personnel", "camping gear benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("camping gear benefit.").must).toEqual(onlySql);
  expect(post("camping  gear benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
