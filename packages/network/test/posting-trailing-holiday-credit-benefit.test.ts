import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["holiday credit benefit", "holiday credit benefit program", "holiday credit provided benefit", "holiday credit allowance benefit", "holiday credit stipend benefit", "holiday credit coverage benefit", "holiday credit perk benefit program", "holiday credit access benefit program", "holiday credit benefit provided", "employee holiday credit benefit", "holiday credit benefit program provided", "holiday credit benefits", "holiday credit benefit included", "holiday credit benefit package", "includes holiday credit benefit", "free holiday credit benefit", "holiday credit benefit-program", "holiday-credit benefit-program", "holiday credit benefit plan", "holiday credit benefit offered", "holiday credit benefits program", "holiday credit-benefit", "holiday-credit benefit", "holiday-credit-benefit", "holiday credit-benefit program", "holiday credit benefits package", "employee holiday credit benefits", "holiday credit benefits included", "holiday-credit benefits", "holiday credit benefits plan", "holiday credit benefits offered", "includes holiday credit benefits", "free holiday credit benefits", "a holiday credit benefit", "the holiday credit benefit", "(holiday credit benefit)", "holiday credit benefit?", "holiday credit benefit:", "holiday credit benefits program provided", "holiday\u2013credit benefit", "a holiday credit benefits", "the holiday credit benefits", "free holiday credit benefits program", "includes holiday credit benefit program", "free holiday credit benefit program", "holiday credit benefit available", "holiday credit benefits available", "employee holiday credit benefits program", "our holiday credit benefit", "with holiday credit benefit", "holiday credit\u2013benefit", "holiday credit benefit for employees", "holiday credit benefits for employees", "holiday credit benefit for all employees", "holiday credit benefit for staff", "holiday credit benefits for staff", "holiday credit benefit for all staff", "holiday credit benefits for all workers", "holiday credit benefit for all teammates", "holiday credit benefit for all personnel", "holiday credit benefits for all members", "holiday credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["holiday credit benefits for all staff", "holiday\u2014credit benefit", "holiday credit\u2014benefit", "holiday\u2014credit benefits", "holiday credit\u2014benefits", "holiday\u2013credit benefits", "holiday credit\u2013benefits", "holiday credit-benefits", "holiday-credit-benefits", "holiday credit-benefits program", "holiday-credit benefits program", "holiday credit benefits for all employees", "holiday-credit benefit program", "holiday-credit benefit plan", "holiday-credit benefits plan", "holiday credit benefit programs", "holiday credit benefits programs", "holiday credit benefits-program", "holiday\u2013credit benefit program", "holiday\u2014credit benefit program", "a holiday credit benefit program", "the holiday credit benefit program", "a holiday credit benefits program", "holiday\u2013credit\u2013benefit", "holiday\u2013credit\u2013benefits", "holiday\u2014credit\u2014benefit", "holiday credit benefit for team", "holiday credit benefits for team", "holiday credit benefit for the team", "holiday credit benefits for the team", "including holiday credit benefit", "including holiday credit benefits", "includes a holiday credit benefit", "includes the holiday credit benefit", "including a holiday credit benefit", "including the holiday credit benefit", "your holiday credit benefit", "holiday credit benefit packages", "holiday credit benefit plans", "holiday credit benefits packages", "holiday credit benefits plans", "holiday credit benefit for everyone", "holiday credit benefits for everyone", "holiday credit benefit for members", "holiday credit benefit for workers", "holiday\u2014credit\u2014benefits", "holiday credit benefit for team members", "holiday credit benefits for team members", "holiday credit benefit for colleagues", "holiday credit benefits for colleagues", "holiday credit benefit for teammates", "holiday credit benefits for teammates", "holiday credit benefits for workers", "holiday credit benefit for all workers", "holiday credit benefit for personnel", "holiday credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("holiday credit benefit.").must).toEqual(onlySql);
  expect(post("holiday  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
