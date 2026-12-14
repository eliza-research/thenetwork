import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sleep pod benefit", "sleep pod benefit program", "sleep pod provided benefit", "sleep pod allowance benefit", "sleep pod stipend benefit", "sleep pod coverage benefit", "sleep pod perk benefit program", "sleep pod access benefit program", "sleep pod benefit provided", "employee sleep pod benefit", "sleep pod benefit program provided", "sleep pod benefits", "sleep pod benefit included", "sleep pod benefit package", "includes sleep pod benefit", "free sleep pod benefit", "sleep pod benefit-program", "sleep-pod benefit-program", "sleep pod benefit plan", "sleep pod benefit offered", "sleep pod benefits program", "sleep pod-benefit", "sleep-pod benefit", "sleep-pod-benefit", "sleep pod-benefit program", "sleep pod benefits package", "employee sleep pod benefits", "sleep pod benefits included", "sleep-pod benefits", "sleep pod benefits plan", "sleep pod benefits offered", "includes sleep pod benefits", "free sleep pod benefits", "a sleep pod benefit", "the sleep pod benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(sleep pod benefit)", "sleep pod benefit?", "sleep pod benefit:", "sleep pod benefits program provided", "sleep\u2013pod benefit", "a sleep pod benefits", "the sleep pod benefits", "free sleep pod benefits program", "includes sleep pod benefit program", "free sleep pod benefit program", "sleep pod benefit available", "sleep pod benefits available", "employee sleep pod benefits program", "our sleep pod benefit", "with sleep pod benefit", "sleep pod\u2013benefit", "sleep pod benefit for employees", "sleep pod benefits for employees", "sleep pod benefit for all employees", "sleep pod benefits for all employees", "sleep pod benefit for staff", "sleep pod benefits for staff", "sleep pod benefit for all staff", "sleep pod benefits for all staff", "sleep\u2014pod benefit", "sleep pod\u2014benefit", "sleep\u2014pod benefits", "sleep pod\u2014benefits", "sleep\u2013pod benefits", "sleep pod\u2013benefits", "sleep pod-benefits", "sleep-pod-benefits", "sleep pod-benefits program", "sleep-pod benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sleep pod benefit.").must).toEqual(onlySql);
  expect(post("sleep  pod benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
