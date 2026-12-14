import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["taxi credit benefit", "taxi credit benefit program", "taxi credit provided benefit", "taxi credit allowance benefit", "taxi credit stipend benefit", "taxi credit coverage benefit", "taxi credit perk benefit program", "taxi credit access benefit program", "taxi credit benefit provided", "employee taxi credit benefit", "taxi credit benefit program provided", "taxi credit benefits", "taxi credit benefit included", "taxi credit benefit package", "includes taxi credit benefit", "free taxi credit benefit", "taxi credit benefit-program", "taxi-credit benefit-program", "taxi credit benefit plan", "taxi credit benefit offered", "taxi credit benefits program", "taxi credit-benefit", "taxi-credit benefit", "taxi-credit-benefit", "taxi credit-benefit program", "taxi credit benefits package", "employee taxi credit benefits", "taxi credit benefits included", "taxi-credit benefits", "taxi credit benefits plan", "taxi credit benefits offered", "includes taxi credit benefits", "free taxi credit benefits", "a taxi credit benefit", "the taxi credit benefit", "(taxi credit benefit)", "taxi credit benefit?", "taxi credit benefit:", "taxi credit benefits program provided", "taxi\u2013credit benefit", "a taxi credit benefits", "the taxi credit benefits", "free taxi credit benefits program", "includes taxi credit benefit program", "free taxi credit benefit program", "taxi credit benefit available", "taxi credit benefits available", "employee taxi credit benefits program", "our taxi credit benefit", "with taxi credit benefit", "taxi credit\u2013benefit", "taxi credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["taxi credit benefits for employees", "taxi credit benefit for all employees", "taxi credit benefits for all employees", "taxi credit benefit for staff", "taxi credit benefits for staff", "taxi credit benefit for all staff", "taxi credit benefits for all staff", "taxi\u2014credit benefit", "taxi credit\u2014benefit", "taxi\u2014credit benefits", "taxi credit\u2014benefits", "taxi\u2013credit benefits", "taxi credit\u2013benefits", "taxi credit-benefits", "taxi-credit-benefits", "taxi credit-benefits program", "taxi-credit benefits program", "taxi-credit benefit program", "taxi-credit benefit plan", "taxi-credit benefits plan", "taxi credit benefit programs", "taxi credit benefits programs", "taxi credit benefits-program", "taxi\u2013credit benefit program", "taxi\u2014credit benefit program", "a taxi credit benefit program", "the taxi credit benefit program", "a taxi credit benefits program", "taxi\u2013credit\u2013benefit", "taxi\u2013credit\u2013benefits", "taxi\u2014credit\u2014benefit", "taxi credit benefit for team", "taxi credit benefits for team", "taxi credit benefit for the team", "taxi credit benefits for the team", "including taxi credit benefit", "including taxi credit benefits", "includes a taxi credit benefit", "includes the taxi credit benefit", "including a taxi credit benefit", "including the taxi credit benefit", "your taxi credit benefit", "taxi credit benefit packages", "taxi credit benefit plans", "taxi credit benefits packages", "taxi credit benefits plans", "taxi credit benefit for everyone", "taxi credit benefits for everyone", "taxi credit benefit for members", "taxi credit benefit for workers", "taxi\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("taxi credit benefit.").must).toEqual(onlySql);
  expect(post("taxi  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
