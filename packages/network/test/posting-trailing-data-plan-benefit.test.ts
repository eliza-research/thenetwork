import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["data plan benefit", "data plan benefit program", "data plan provided benefit", "data plan allowance benefit", "data plan stipend benefit", "data plan coverage benefit", "data plan perk benefit program", "data plan access benefit program", "data plan benefit provided", "employee data plan benefit", "data plan benefit program provided", "data plan benefits", "data plan benefit included", "data plan benefit package", "includes data plan benefit", "free data plan benefit", "data plan benefit-program", "data-plan benefit-program", "data plan benefit plan", "data plan benefit offered", "data plan benefits program", "data plan-benefit", "data-plan benefit", "data-plan-benefit", "data plan-benefit program", "data plan benefits package", "employee data plan benefits", "data plan benefits included", "data-plan benefits", "data plan benefits plan", "data plan benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes data plan benefits", "free data plan benefits", "a data plan benefit", "the data plan benefit", "(data plan benefit)", "data plan benefit?", "data plan benefit:", "data plan benefits program provided", "data\u2013plan benefit", "a data plan benefits", "the data plan benefits", "free data plan benefits program", "includes data plan benefit program", "free data plan benefit program", "data plan benefit available", "data plan benefits available", "employee data plan benefits program", "our data plan benefit", "with data plan benefit", "data plan\u2013benefit", "data plan benefit for employees", "data plan benefits for employees", "data plan benefit for all employees", "data plan benefits for all employees", "data plan benefit for staff", "data plan benefits for staff", "data plan benefit for all staff", "data plan benefits for all staff", "data\u2014plan benefit", "data plan\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("data plan benefit.").must).toEqual(onlySql);
  expect(post("data  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
