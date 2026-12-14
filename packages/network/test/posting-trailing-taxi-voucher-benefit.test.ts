import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["taxi voucher benefit", "taxi voucher benefit program", "taxi voucher provided benefit", "taxi voucher allowance benefit", "taxi voucher stipend benefit", "taxi voucher coverage benefit", "taxi voucher perk benefit program", "taxi voucher access benefit program", "taxi voucher benefit provided", "employee taxi voucher benefit", "taxi voucher benefit program provided", "taxi voucher benefits", "taxi voucher benefit included", "taxi voucher benefit package", "includes taxi voucher benefit", "free taxi voucher benefit", "taxi voucher benefit-program", "taxi-voucher benefit-program", "taxi voucher benefit plan", "taxi voucher benefit offered", "taxi voucher benefits program", "taxi voucher-benefit", "taxi-voucher benefit", "taxi-voucher-benefit", "taxi voucher-benefit program", "taxi voucher benefits package", "employee taxi voucher benefits", "taxi voucher benefits included", "taxi-voucher benefits", "taxi voucher benefits plan", "taxi voucher benefits offered", "includes taxi voucher benefits", "free taxi voucher benefits", "a taxi voucher benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the taxi voucher benefit", "(taxi voucher benefit)", "taxi voucher benefit?", "taxi voucher benefit:", "taxi voucher benefits program provided", "taxi\u2013voucher benefit", "a taxi voucher benefits", "the taxi voucher benefits", "free taxi voucher benefits program", "includes taxi voucher benefit program", "free taxi voucher benefit program", "taxi voucher benefit available", "taxi voucher benefits available", "employee taxi voucher benefits program", "our taxi voucher benefit", "with taxi voucher benefit", "taxi voucher\u2013benefit", "taxi voucher benefit for employees", "taxi voucher benefits for employees", "taxi voucher benefit for all employees", "taxi voucher benefits for all employees", "taxi voucher benefit for staff", "taxi voucher benefits for staff", "taxi voucher benefit for all staff", "taxi voucher benefits for all staff", "taxi\u2014voucher benefit", "taxi voucher\u2014benefit", "taxi\u2014voucher benefits", "taxi voucher\u2014benefits", "taxi\u2013voucher benefits", "taxi voucher\u2013benefits", "taxi voucher-benefits", "taxi-voucher-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("taxi voucher benefit.").must).toEqual(onlySql);
  expect(post("taxi  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
