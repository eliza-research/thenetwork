import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet plan benefit", "internet plan benefit program", "internet plan provided benefit", "internet plan allowance benefit", "internet plan stipend benefit", "internet plan coverage benefit", "internet plan perk benefit program", "internet plan access benefit program", "internet plan benefit provided", "employee internet plan benefit", "internet plan benefit program provided", "internet plan benefits", "internet plan benefit included", "internet plan benefit package", "includes internet plan benefit", "free internet plan benefit", "internet plan benefit-program", "internet-plan benefit-program", "internet plan benefit plan", "internet plan benefit offered", "internet plan benefits program", "internet plan-benefit", "internet-plan benefit", "internet-plan-benefit", "internet plan-benefit program", "internet plan benefits package", "employee internet plan benefits", "internet plan benefits included", "internet-plan benefits", "internet plan benefits plan", "internet plan benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes internet plan benefits", "free internet plan benefits", "a internet plan benefit", "the internet plan benefit", "(internet plan benefit)", "internet plan benefit?", "internet plan benefit:", "internet plan benefits program provided", "internet\u2013plan benefit", "a internet plan benefits", "the internet plan benefits", "free internet plan benefits program", "includes internet plan benefit program", "free internet plan benefit program", "internet plan benefit available", "internet plan benefits available", "employee internet plan benefits program", "our internet plan benefit", "with internet plan benefit", "internet plan\u2013benefit", "internet plan benefit for employees", "internet plan benefits for employees", "internet plan benefit for all employees", "internet plan benefits for all employees", "internet plan benefit for staff", "internet plan benefits for staff", "internet plan benefit for all staff", "internet plan benefits for all staff", "internet\u2014plan benefit", "internet plan\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet plan benefit.").must).toEqual(onlySql);
  expect(post("internet  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
