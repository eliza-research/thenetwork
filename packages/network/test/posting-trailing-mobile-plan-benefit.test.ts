import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mobile plan benefit", "mobile plan benefit program", "mobile plan provided benefit", "mobile plan allowance benefit", "mobile plan stipend benefit", "mobile plan coverage benefit", "mobile plan perk benefit program", "mobile plan access benefit program", "mobile plan benefit provided", "employee mobile plan benefit", "mobile plan benefit program provided", "mobile plan benefits", "mobile plan benefit included", "mobile plan benefit package", "includes mobile plan benefit", "free mobile plan benefit", "mobile plan benefit-program", "mobile-plan benefit-program", "mobile plan benefit plan", "mobile plan benefit offered", "mobile plan benefits program", "mobile plan-benefit", "mobile-plan benefit", "mobile-plan-benefit", "mobile plan-benefit program", "mobile plan benefits package", "employee mobile plan benefits", "mobile plan benefits included", "mobile-plan benefits", "mobile plan benefits plan", "mobile plan benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes mobile plan benefits", "free mobile plan benefits", "a mobile plan benefit", "the mobile plan benefit", "(mobile plan benefit)", "mobile plan benefit?", "mobile plan benefit:", "mobile plan benefits program provided", "mobile\u2013plan benefit", "a mobile plan benefits", "the mobile plan benefits", "free mobile plan benefits program", "includes mobile plan benefit program", "free mobile plan benefit program", "mobile plan benefit available", "mobile plan benefits available", "employee mobile plan benefits program", "our mobile plan benefit", "with mobile plan benefit", "mobile plan\u2013benefit", "mobile plan benefit for employees", "mobile plan benefits for employees", "mobile plan benefit for all employees", "mobile plan benefits for all employees", "mobile plan benefit for staff", "mobile plan benefits for staff", "mobile plan benefit for all staff", "mobile plan benefits for all staff", "mobile\u2014plan benefit", "mobile plan\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mobile plan benefit.").must).toEqual(onlySql);
  expect(post("mobile  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
