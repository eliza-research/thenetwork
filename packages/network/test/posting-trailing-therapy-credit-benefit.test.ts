import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["therapy credit benefit", "therapy credit benefit program", "therapy credit provided benefit", "therapy credit allowance benefit", "therapy credit stipend benefit", "therapy credit coverage benefit", "therapy credit perk benefit program", "therapy credit access benefit program", "therapy credit benefit provided", "employee therapy credit benefit", "therapy credit benefit program provided", "therapy credit benefits", "therapy credit benefit included", "therapy credit benefit package", "includes therapy credit benefit", "free therapy credit benefit", "therapy credit benefit-program", "therapy-credit benefit-program", "therapy credit benefit plan", "therapy credit benefit offered", "therapy credit benefits program", "therapy credit-benefit", "therapy-credit benefit", "therapy-credit-benefit", "therapy credit-benefit program", "therapy credit benefits package", "employee therapy credit benefits", "therapy credit benefits included", "therapy-credit benefits", "therapy credit benefits plan", "therapy credit benefits offered", "includes therapy credit benefits", "free therapy credit benefits", "a therapy credit benefit", "the therapy credit benefit", "(therapy credit benefit)", "therapy credit benefit?", "therapy credit benefit:", "therapy credit benefits program provided", "therapy\u2013credit benefit", "a therapy credit benefits", "the therapy credit benefits", "free therapy credit benefits program", "includes therapy credit benefit program", "free therapy credit benefit program", "therapy credit benefit available", "therapy credit benefits available", "employee therapy credit benefits program", "our therapy credit benefit", "with therapy credit benefit", "therapy credit\u2013benefit", "therapy credit benefit for employees", "therapy credit benefit for team members", "therapy credit benefits for team members", "therapy credit benefit for colleagues", "therapy credit benefits for colleagues", "therapy credit benefit for teammates", "therapy credit benefits for teammates", "therapy credit benefits for workers", "therapy credit benefit for all workers", "therapy credit benefit for personnel", "therapy credit benefits for personnel", "therapy credit benefits for all workers", "therapy credit benefit for all teammates", "therapy credit benefit for all personnel", "therapy credit benefits for all members", "therapy credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["therapy credit benefits for employees", "therapy credit benefit for all employees", "therapy credit benefit for staff", "therapy credit benefits for staff", "therapy credit benefit for all staff", "therapy credit benefits for all staff", "therapy\u2014credit benefit", "therapy credit\u2014benefit", "therapy\u2014credit benefits", "therapy credit\u2014benefits", "therapy\u2013credit benefits", "therapy credit\u2013benefits", "therapy credit-benefits", "therapy-credit-benefits", "therapy credit-benefits program", "therapy-credit benefits program", "therapy credit benefits for all employees", "therapy-credit benefit program", "therapy-credit benefit plan", "therapy-credit benefits plan", "therapy credit benefit programs", "therapy credit benefits programs", "therapy credit benefits-program", "therapy\u2013credit benefit program", "therapy\u2014credit benefit program", "a therapy credit benefit program", "the therapy credit benefit program", "a therapy credit benefits program", "therapy\u2013credit\u2013benefit", "therapy\u2013credit\u2013benefits", "therapy\u2014credit\u2014benefit", "therapy credit benefit for team", "therapy credit benefits for team", "therapy credit benefit for the team", "therapy credit benefits for the team", "including therapy credit benefit", "including therapy credit benefits", "includes a therapy credit benefit", "includes the therapy credit benefit", "including a therapy credit benefit", "including the therapy credit benefit", "your therapy credit benefit", "therapy credit benefit packages", "therapy credit benefit plans", "therapy credit benefits packages", "therapy credit benefits plans", "therapy credit benefit for everyone", "therapy credit benefits for everyone", "therapy credit benefit for members", "therapy credit benefit for workers", "therapy\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("therapy credit benefit.").must).toEqual(onlySql);
  expect(post("therapy  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
