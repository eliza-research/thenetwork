import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["docking station benefit", "docking station benefit program", "docking station provided benefit", "docking station allowance benefit", "docking station stipend benefit", "docking station coverage benefit", "docking station perk benefit program", "docking station access benefit program", "docking station benefit provided", "employee docking station benefit", "docking station benefit program provided", "docking station benefits", "docking station benefit included", "docking station benefit package", "includes docking station benefit", "free docking station benefit", "docking station benefit-program", "docking-station benefit-program", "docking station benefit plan", "docking station benefit offered", "docking station benefits program", "docking station-benefit", "docking-station benefit", "docking-station-benefit", "docking station-benefit program", "docking station benefits package", "employee docking station benefits", "docking station benefits included", "docking-station benefits", "docking station benefits plan", "docking station benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes docking station benefits", "free docking station benefits", "a docking station benefit", "the docking station benefit", "(docking station benefit)", "docking station benefit?", "docking station benefit:", "docking\u2013station benefit", "a docking station benefits", "the docking station benefits", "free docking station benefits program", "includes docking station benefit program", "free docking station benefit program", "docking station benefit available", "docking station benefits available", "our docking station benefit", "with docking station benefit", "docking station\u2013benefit", "docking station benefit for employees", "docking station benefits for employees", "docking station benefit for staff", "docking station benefits for staff", "docking station benefit for all staff", "docking station benefits for all staff", "docking\u2014station benefit", "docking station\u2014benefit", "docking\u2014station benefits", "docking station\u2014benefits", "docking\u2013station benefits", "docking station\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("docking station benefit.").must).toEqual(onlySql);
  expect(post("docking  station benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
