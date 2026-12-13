import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing sign-on bonus or weekly-pay clause is not a must-have skill", () => {
  expect(post("sign-on bonus").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("signing bonus").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("weekly pay").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("paid weekly").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing benefits, 401k or insurance clause is not a must-have skill", () => {
  expect(post("great benefits").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("competitive benefits package").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("401k matching").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("401(k) match").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("health insurance provided").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("tuition reimbursement").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("paid holidays").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("comp-adjacent skills and a plain list are unchanged", () => {
  expect(post("health insurance administration").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "health_insurance_administration", level: 2 }]);
  expect(post("401k administration").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "401k_administration", level: 2 }]);
  expect(post("weekly payroll").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "weekly_payroll", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
