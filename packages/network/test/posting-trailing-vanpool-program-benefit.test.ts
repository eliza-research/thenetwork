import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vanpool program benefit", "vanpool program benefit program", "vanpool program provided benefit", "vanpool program allowance benefit", "vanpool program stipend benefit", "vanpool program coverage benefit", "vanpool program perk benefit program", "vanpool program access benefit program", "vanpool program benefit provided", "employee vanpool program benefit", "vanpool program benefit program provided", "vanpool program benefits", "vanpool program benefit included", "vanpool program benefit package", "includes vanpool program benefit", "free vanpool program benefit", "vanpool program benefit-program", "vanpool-program benefit-program", "vanpool program benefit plan", "vanpool program benefit offered", "vanpool program benefits program", "vanpool program-benefit", "vanpool-program benefit", "vanpool-program-benefit", "vanpool program-benefit program", "vanpool program benefits package", "employee vanpool program benefits", "vanpool program benefits included", "vanpool-program benefits", "vanpool program benefits plan", "vanpool program benefits offered", "includes vanpool program benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free vanpool program benefits", "a vanpool program benefit", "the vanpool program benefit", "(vanpool program benefit)", "vanpool program benefit?", "vanpool program benefit:", "vanpool\u2013program benefit", "a vanpool program benefits", "the vanpool program benefits", "free vanpool program benefits program", "includes vanpool program benefit program", "free vanpool program benefit program", "vanpool program benefit available", "vanpool program benefits available", "our vanpool program benefit", "with vanpool program benefit", "vanpool program\u2013benefit", "vanpool program benefit for employees", "vanpool program benefits for employees", "vanpool program benefit for staff", "vanpool program benefits for staff", "vanpool program benefit for all staff", "vanpool program benefits for all staff", "vanpool\u2014program benefit", "vanpool program\u2014benefit", "vanpool\u2014program benefits", "vanpool program\u2014benefits", "vanpool\u2013program benefits", "vanpool program\u2013benefits", "vanpool program-benefits", "vanpool-program-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vanpool program benefit.").must).toEqual(onlySql);
  expect(post("vanpool  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
