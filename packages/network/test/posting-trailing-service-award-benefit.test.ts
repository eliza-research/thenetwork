import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["service award benefit", "service award benefit program", "service award provided benefit", "service award allowance benefit", "service award stipend benefit", "service award coverage benefit", "service award perk benefit program", "service award access benefit program", "service award benefit provided", "employee service award benefit", "service award benefit program provided", "service award benefits", "service award benefit included", "service award benefit package", "includes service award benefit", "free service award benefit", "service award benefit-program", "service-award benefit-program", "service award benefit plan", "service award benefit offered", "service award benefits program", "service award-benefit", "service-award benefit", "service-award-benefit", "service award-benefit program", "service award benefits package", "employee service award benefits", "service award benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["service-award benefits", "service award benefits plan", "service award benefits offered", "includes service award benefits", "free service award benefits", "a service award benefit", "the service award benefit", "(service award benefit)", "service award benefit?", "service award benefit:", "service award benefits program provided", "service\u2013award benefit", "a service award benefits", "the service award benefits", "free service award benefits program", "includes service award benefit program", "free service award benefit program", "service award benefit available", "service award benefits available", "employee service award benefits program", "our service award benefit", "with service award benefit", "service award\u2013benefit", "service award benefit for employees", "service award benefits for employees", "service award benefit for all employees", "service award benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("service award benefit.").must).toEqual(onlySql);
  expect(post("service  award benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
