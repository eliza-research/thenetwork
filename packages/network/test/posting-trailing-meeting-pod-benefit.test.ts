import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meeting pod benefit", "meeting pod benefit program", "meeting pod provided benefit", "meeting pod allowance benefit", "meeting pod stipend benefit", "meeting pod coverage benefit", "meeting pod perk benefit program", "meeting pod access benefit program", "meeting pod benefit provided", "employee meeting pod benefit", "meeting pod benefit program provided", "meeting pod benefits", "meeting pod benefit included", "meeting pod benefit package", "includes meeting pod benefit", "free meeting pod benefit", "meeting pod benefit-program", "meeting-pod benefit-program", "meeting pod benefit plan", "meeting pod benefit offered", "meeting pod benefits program", "meeting pod-benefit", "meeting-pod benefit", "meeting-pod-benefit", "meeting pod-benefit program", "meeting pod benefits package", "employee meeting pod benefits", "meeting pod benefits included", "meeting-pod benefits", "meeting pod benefits plan", "meeting pod benefits offered", "includes meeting pod benefits", "free meeting pod benefits", "a meeting pod benefit", "the meeting pod benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(meeting pod benefit)", "meeting pod benefit?", "meeting pod benefit:", "meeting pod benefits program provided", "meeting\u2013pod benefit", "a meeting pod benefits", "the meeting pod benefits", "free meeting pod benefits program", "includes meeting pod benefit program", "free meeting pod benefit program", "meeting pod benefit available", "meeting pod benefits available", "employee meeting pod benefits program", "our meeting pod benefit", "with meeting pod benefit", "meeting pod\u2013benefit", "meeting pod benefit for employees", "meeting pod benefits for employees", "meeting pod benefit for all employees", "meeting pod benefits for all employees", "meeting pod benefit for staff", "meeting pod benefits for staff", "meeting pod benefit for all staff", "meeting pod benefits for all staff", "meeting\u2014pod benefit", "meeting pod\u2014benefit", "meeting\u2014pod benefits", "meeting pod\u2014benefits", "meeting\u2013pod benefits", "meeting pod\u2013benefits", "meeting pod-benefits", "meeting-pod-benefits", "meeting pod-benefits program", "meeting-pod benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meeting pod benefit.").must).toEqual(onlySql);
  expect(post("meeting  pod benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
