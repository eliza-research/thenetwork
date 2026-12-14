import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["commuter benefits benefit", "commuter benefits benefit program", "commuter benefits provided benefit", "commuter benefits allowance benefit", "commuter benefits stipend benefit", "commuter benefits coverage benefit", "commuter benefits perk benefit program", "commuter benefits access benefit program", "commuter benefits benefit provided", "employee commuter benefits benefit", "commuter benefits benefits", "commuter benefits benefit included", "commuter benefits benefit package", "includes commuter benefits benefit", "free commuter benefits benefit", "commuter benefits benefit-program", "commuter-benefits benefit-program", "commuter benefits benefit plan", "commuter benefits benefit offered", "commuter benefits benefits program", "commuter benefits-benefit", "commuter-benefits benefit", "commuter-benefits-benefit", "commuter benefits-benefit program", "commuter benefits benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee commuter benefits benefits", "commuter benefits benefits included", "commuter-benefits benefits", "commuter benefits benefits plan", "commuter benefits benefits offered", "includes commuter benefits benefits", "free commuter benefits benefits", "a commuter benefits benefit", "the commuter benefits benefit", "(commuter benefits benefit)", "commuter benefits benefit?", "commuter benefits benefit:", "commuter\u2013benefits benefit", "a commuter benefits benefits", "the commuter benefits benefits", "free commuter benefits benefits program", "free commuter benefits benefit program", "commuter benefits benefit available", "commuter benefits benefits available", "our commuter benefits benefit", "with commuter benefits benefit", "commuter benefits\u2013benefit", "commuter benefits benefit for employees", "commuter benefits benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("commuter benefits benefit.").must).toEqual(onlySql);
  expect(post("commuter  benefits benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
