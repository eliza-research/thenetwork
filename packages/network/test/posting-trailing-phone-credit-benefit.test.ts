import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone credit benefit", "phone credit benefit program", "phone credit provided benefit", "phone credit allowance benefit", "phone credit stipend benefit", "phone credit coverage benefit", "phone credit perk benefit program", "phone credit access benefit program", "phone credit benefit provided", "employee phone credit benefit", "phone credit benefit program provided", "phone credit benefits", "phone credit benefit included", "phone credit benefit package", "includes phone credit benefit", "free phone credit benefit", "phone credit benefit-program", "phone-credit benefit-program", "phone credit benefit plan", "phone credit benefit offered", "phone credit benefits program", "phone credit-benefit", "phone-credit benefit", "phone-credit-benefit", "phone credit-benefit program", "phone credit benefits package", "employee phone credit benefits", "phone credit benefits included", "phone-credit benefits", "phone credit benefits plan", "phone credit benefits offered", "includes phone credit benefits", "free phone credit benefits", "a phone credit benefit", "the phone credit benefit", "(phone credit benefit)", "phone credit benefit?", "phone credit benefit:", "phone credit benefits program provided", "phone\u2013credit benefit", "a phone credit benefits", "the phone credit benefits", "free phone credit benefits program", "includes phone credit benefit program", "free phone credit benefit program", "phone credit benefit available", "phone credit benefits available", "employee phone credit benefits program", "our phone credit benefit", "with phone credit benefit", "phone credit\u2013benefit", "phone credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["phone credit benefits for employees", "phone credit benefit for all employees", "phone credit benefits for all employees", "phone credit benefit for staff", "phone credit benefits for staff", "phone credit benefit for all staff", "phone credit benefits for all staff", "phone\u2014credit benefit", "phone credit\u2014benefit", "phone\u2014credit benefits", "phone credit\u2014benefits", "phone\u2013credit benefits", "phone credit\u2013benefits", "phone credit-benefits", "phone-credit-benefits", "phone credit-benefits program", "phone-credit benefits program", "phone-credit benefit program", "phone-credit benefit plan", "phone-credit benefits plan", "phone credit benefit programs", "phone credit benefits programs", "phone credit benefits-program", "phone\u2013credit benefit program", "phone\u2014credit benefit program", "a phone credit benefit program", "the phone credit benefit program", "a phone credit benefits program", "phone\u2013credit\u2013benefit", "phone\u2013credit\u2013benefits", "phone\u2014credit\u2014benefit", "phone credit benefit for team", "phone credit benefits for team", "phone credit benefit for the team", "phone credit benefits for the team", "including phone credit benefit", "including phone credit benefits", "includes a phone credit benefit", "includes the phone credit benefit", "including a phone credit benefit", "including the phone credit benefit", "your phone credit benefit", "phone credit benefit packages", "phone credit benefit plans", "phone credit benefits packages", "phone credit benefits plans", "phone credit benefit for everyone", "phone credit benefits for everyone", "phone credit benefit for members", "phone credit benefit for workers", "phone\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone credit benefit.").must).toEqual(onlySql);
  expect(post("phone  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
