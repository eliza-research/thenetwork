import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["remote days benefit", "remote days benefit program", "remote days provided benefit", "remote days allowance benefit", "remote days stipend benefit", "remote days coverage benefit", "remote days perk benefit program", "remote days access benefit program", "remote days benefit provided", "employee remote days benefit", "remote days benefit program provided", "remote days benefits", "remote days benefit included", "remote days benefit package", "includes remote days benefit", "free remote days benefit", "remote days benefit-program", "remote-days benefit-program", "remote days benefit plan", "remote days benefit offered", "remote days benefits program", "remote days-benefit", "remote-days benefit", "remote-days-benefit", "remote days-benefit program", "remote days benefits package", "employee remote days benefits", "remote days benefits included", "remote-days benefits", "remote days benefits plan", "remote days benefits offered", "includes remote days benefits", "free remote days benefits", "a remote days benefit", "the remote days benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(remote days benefit)", "remote days benefit?", "remote days benefit:", "remote days benefits program provided", "remote\u2013days benefit", "a remote days benefits", "the remote days benefits", "free remote days benefits program", "includes remote days benefit program", "free remote days benefit program", "remote days benefit available", "remote days benefits available", "employee remote days benefits program", "our remote days benefit", "with remote days benefit", "remote days\u2013benefit", "remote days benefit for employees", "remote days benefits for employees", "remote days benefit for all employees", "remote days benefits for all employees", "remote days benefit for staff", "remote days benefits for staff", "remote days benefit for all staff", "remote days benefits for all staff", "remote\u2014days benefit", "remote days\u2014benefit", "remote\u2014days benefits", "remote days\u2014benefits", "remote\u2013days benefits", "remote days\u2013benefits", "remote days-benefits", "remote-days-benefits", "remote days-benefits program", "remote-days benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("remote days benefit.").must).toEqual(onlySql);
  expect(post("remote  days benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
