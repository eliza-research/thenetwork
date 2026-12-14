import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["van service benefit", "van service benefit program", "van service provided benefit", "van service allowance benefit", "van service stipend benefit", "van service coverage benefit", "van service perk benefit program", "van service access benefit program", "van service benefit provided", "employee van service benefit", "van service benefit program provided", "van service benefits", "van service benefit included", "van service benefit package", "includes van service benefit", "free van service benefit", "van service benefit-program", "van-service benefit-program", "van service benefit plan", "van service benefit offered", "van service benefits program", "van service-benefit", "van-service benefit", "van-service-benefit", "van service-benefit program", "van service benefits package", "employee van service benefits", "van service benefits included", "van-service benefits", "van service benefits plan", "van service benefits offered", "includes van service benefits", "free van service benefits", "a van service benefit", "the van service benefit", "(van service benefit)", "van service benefit?", "van service benefit:", "van service benefits program provided", "van\u2013service benefit", "a van service benefits", "the van service benefits", "free van service benefits program", "includes van service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free van service benefit program", "van service benefit available", "van service benefits available", "employee van service benefits program", "our van service benefit", "with van service benefit", "van service\u2013benefit", "van service benefit for employees", "van service benefits for employees", "van service benefit for all employees", "van service benefits for all employees", "van service benefit for staff", "van service benefits for staff", "van service benefit for all staff", "van service benefits for all staff", "van\u2014service benefit", "van service\u2014benefit", "van\u2014service benefits", "van service\u2014benefits", "van\u2013service benefits", "van service\u2013benefits", "van service-benefits", "van-service-benefits", "van service-benefits program", "van-service benefits program", "van-service benefit program", "van-service benefit plan", "van-service benefits plan", "van service benefit programs", "van service benefits programs", "van service benefits-program", "van\u2013service benefit program", "van\u2014service benefit program", "a van service benefit program", "the van service benefit program", "a van service benefits program", "van\u2013service\u2013benefit", "van\u2013service\u2013benefits", "van\u2014service\u2014benefit", "van service benefit for team", "van service benefits for team", "van service benefit for the team", "van service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("van service benefit.").must).toEqual(onlySql);
  expect(post("van  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
