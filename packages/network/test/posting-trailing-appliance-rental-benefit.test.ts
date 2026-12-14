import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["appliance rental benefit", "appliance rental benefit program", "appliance rental provided benefit", "appliance rental allowance benefit", "appliance rental stipend benefit", "appliance rental coverage benefit", "appliance rental perk benefit program", "appliance rental access benefit program", "appliance rental benefit provided", "employee appliance rental benefit", "appliance rental benefits", "appliance rental benefit included", "appliance rental benefit package", "includes appliance rental benefit", "free appliance rental benefit", "appliance rental benefit-program", "appliance-rental benefit-program", "appliance rental benefit plan", "appliance rental benefit offered", "appliance rental benefits program", "appliance rental-benefit", "appliance-rental benefit", "appliance-rental-benefit", "appliance rental-benefit program", "appliance rental benefits package", "employee appliance rental benefits", "appliance rental benefits included", "appliance-rental benefits", "appliance rental benefits plan", "appliance rental benefits offered", "includes appliance rental benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free appliance rental benefits", "a appliance rental benefit", "the appliance rental benefit", "(appliance rental benefit)", "appliance rental benefit?", "appliance rental benefit:", "appliance\u2013rental benefit", "a appliance rental benefits", "the appliance rental benefits", "free appliance rental benefits program", "free appliance rental benefit program", "appliance rental benefit available", "appliance rental benefits available", "our appliance rental benefit", "with appliance rental benefit", "appliance rental\u2013benefit", "appliance rental benefit for employees", "appliance rental benefits for employees", "appliance rental benefit for staff", "appliance rental benefits for staff", "appliance rental benefit for all staff", "appliance rental benefits for all staff", "appliance\u2014rental benefit", "appliance rental\u2014benefit", "appliance\u2014rental benefits", "appliance rental\u2014benefits", "appliance\u2013rental benefits", "appliance rental\u2013benefits", "appliance rental-benefits", "appliance-rental-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("appliance rental benefit.").must).toEqual(onlySql);
  expect(post("appliance  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
