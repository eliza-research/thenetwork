import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone plan benefit", "phone plan benefit program", "phone plan provided benefit", "phone plan allowance benefit", "phone plan stipend benefit", "phone plan coverage benefit", "phone plan perk benefit program", "phone plan access benefit program", "phone plan benefit provided", "employee phone plan benefit", "phone plan benefit program provided", "phone plan benefits", "phone plan benefit included", "phone plan benefit package", "includes phone plan benefit", "free phone plan benefit", "phone plan benefit-program", "phone-plan benefit-program", "phone plan benefit plan", "phone plan benefit offered", "phone plan benefits program", "phone plan-benefit", "phone-plan benefit", "phone-plan-benefit", "phone plan-benefit program", "phone plan benefits package", "employee phone plan benefits", "phone plan benefits included", "phone-plan benefits", "phone plan benefits plan", "phone plan benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes phone plan benefits", "free phone plan benefits", "a phone plan benefit", "the phone plan benefit", "(phone plan benefit)", "phone plan benefit?", "phone plan benefit:", "phone plan benefits program provided", "phone\u2013plan benefit", "a phone plan benefits", "the phone plan benefits", "free phone plan benefits program", "includes phone plan benefit program", "free phone plan benefit program", "phone plan benefit available", "phone plan benefits available", "employee phone plan benefits program", "our phone plan benefit", "with phone plan benefit", "phone plan\u2013benefit", "phone plan benefit for employees", "phone plan benefits for employees", "phone plan benefit for all employees", "phone plan benefits for all employees", "phone plan benefit for staff", "phone plan benefits for staff", "phone plan benefit for all staff", "phone plan benefits for all staff", "phone\u2014plan benefit", "phone plan\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone plan benefit.").must).toEqual(onlySql);
  expect(post("phone  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
