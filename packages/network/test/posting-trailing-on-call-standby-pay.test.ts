import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["on-call pay", "standby pay", "on call pay", "callback pay", "call-back pay", "standby allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["on-call stipend", "on-call premium"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("incident management").must).toEqual([...onlySql, { skill: "incident_management", level: 2 }]);
  expect(post("escalation management").must).toEqual([...onlySql, { skill: "escalation_management", level: 2 }]);
  expect(post("incident response").must).toEqual([...onlySql, { skill: "incident_response", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
