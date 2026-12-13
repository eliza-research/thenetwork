import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mileage reimbursement", "travel reimbursement", "cell phone reimbursement", "certification reimbursement", "parking reimbursement", "gym reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["uniform allowance", "tool allowance", "boot allowance", "uniform provided", "ppe provided", "per diem", "hazard pay", "shift differential", "night differential"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("reimbursement processing").must).toEqual([...onlySql, { skill: "reimbursement_processing", level: 2 }]);
  expect(post("travel management").must).toEqual([...onlySql, { skill: "travel_management", level: 2 }]);
  expect(post("hazard analysis").must).toEqual([...onlySql, { skill: "hazard_analysis", level: 2 }]);
  expect(post("differential equations").must).toEqual([...onlySql, { skill: "differential_equations", level: 2 }]);
  expect(post("uniform design").must).toEqual([...onlySql, { skill: "uniform_design", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
