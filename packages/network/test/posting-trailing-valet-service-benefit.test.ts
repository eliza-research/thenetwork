import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["valet service benefit", "valet service benefit program", "valet service provided benefit", "valet service allowance benefit", "valet service stipend benefit", "valet service coverage benefit", "valet service perk benefit program", "valet service access benefit program", "valet service benefit provided", "employee valet service benefit", "valet service benefit program provided", "valet service benefits", "valet service benefit included", "valet service benefit package", "includes valet service benefit", "free valet service benefit", "valet service benefit-program", "valet-service benefit-program", "valet service benefit plan", "valet service benefit offered", "valet service benefits program", "valet service-benefit", "valet-service benefit", "valet-service-benefit", "valet service-benefit program", "valet service benefits package", "employee valet service benefits", "valet service benefits included", "valet-service benefits", "valet service benefits plan", "valet service benefits offered", "includes valet service benefits", "free valet service benefits", "a valet service benefit", "the valet service benefit", "(valet service benefit)", "valet service benefit?", "valet service benefit:", "valet service benefits program provided", "valet\u2013service benefit", "a valet service benefits", "the valet service benefits", "free valet service benefits program", "includes valet service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free valet service benefit program", "valet service benefit available", "valet service benefits available", "employee valet service benefits program", "our valet service benefit", "with valet service benefit", "valet service\u2013benefit", "valet service benefit for employees", "valet service benefits for employees", "valet service benefit for all employees", "valet service benefits for all employees", "valet service benefit for staff", "valet service benefits for staff", "valet service benefit for all staff", "valet service benefits for all staff", "valet\u2014service benefit", "valet service\u2014benefit", "valet\u2014service benefits", "valet service\u2014benefits", "valet\u2013service benefits", "valet service\u2013benefits", "valet service-benefits", "valet-service-benefits", "valet service-benefits program", "valet-service benefits program", "valet-service benefit program", "valet-service benefit plan", "valet-service benefits plan", "valet service benefit programs", "valet service benefits programs", "valet service benefits-program", "valet\u2013service benefit program", "valet\u2014service benefit program", "a valet service benefit program", "the valet service benefit program", "a valet service benefits program", "valet\u2013service\u2013benefit", "valet\u2013service\u2013benefits", "valet\u2014service\u2014benefit", "valet service benefit for team", "valet service benefits for team", "valet service benefit for the team", "valet service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("valet service benefit.").must).toEqual(onlySql);
  expect(post("valet  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
