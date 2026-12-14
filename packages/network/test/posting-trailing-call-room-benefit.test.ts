import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["call room benefit", "call room benefit program", "call room provided benefit", "call room allowance benefit", "call room stipend benefit", "call room coverage benefit", "call room perk benefit program", "call room access benefit program", "call room benefit provided", "employee call room benefit", "call room benefit program provided", "call room benefits", "call room benefit included", "call room benefit package", "includes call room benefit", "free call room benefit", "call room benefit-program", "call-room benefit-program", "call room benefit plan", "call room benefit offered", "call room benefits program", "call room-benefit", "call-room benefit", "call-room-benefit", "call room-benefit program", "call room benefits package", "employee call room benefits", "call room benefits included", "call-room benefits", "call room benefits plan", "call room benefits offered", "includes call room benefits", "free call room benefits", "a call room benefit", "the call room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(call room benefit)", "call room benefit?", "call room benefit:", "call room benefits program provided", "call\u2013room benefit", "a call room benefits", "the call room benefits", "free call room benefits program", "includes call room benefit program", "free call room benefit program", "call room benefit available", "call room benefits available", "employee call room benefits program", "our call room benefit", "with call room benefit", "call room\u2013benefit", "call room benefit for employees", "call room benefits for employees", "call room benefit for all employees", "call room benefits for all employees", "call room benefit for staff", "call room benefits for staff", "call room benefit for all staff", "call room benefits for all staff", "call\u2014room benefit", "call room\u2014benefit", "call\u2014room benefits", "call room\u2014benefits", "call\u2013room benefits", "call room\u2013benefits", "call room-benefits", "call-room-benefits", "call room-benefits program", "call-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("call room benefit.").must).toEqual(onlySql);
  expect(post("call  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
