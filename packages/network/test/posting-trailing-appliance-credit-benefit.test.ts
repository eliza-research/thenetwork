import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["appliance credit benefit", "appliance credit benefit program", "appliance credit provided benefit", "appliance credit allowance benefit", "appliance credit stipend benefit", "appliance credit coverage benefit", "appliance credit perk benefit program", "appliance credit access benefit program", "appliance credit benefit provided", "employee appliance credit benefit", "appliance credit benefits", "appliance credit benefit included", "appliance credit benefit package", "includes appliance credit benefit", "free appliance credit benefit", "appliance credit benefit-program", "appliance-credit benefit-program", "appliance credit benefit plan", "appliance credit benefit offered", "appliance credit benefits program", "appliance credit-benefit", "appliance-credit benefit", "appliance-credit-benefit", "appliance credit-benefit program", "appliance credit benefits package", "employee appliance credit benefits", "appliance credit benefits included", "appliance-credit benefits", "appliance credit benefits plan", "appliance credit benefits offered", "includes appliance credit benefits", "free appliance credit benefits", "a appliance credit benefit", "the appliance credit benefit", "(appliance credit benefit)", "appliance credit benefit?", "appliance credit benefit:", "appliance\u2013credit benefit", "a appliance credit benefits", "the appliance credit benefits", "free appliance credit benefits program", "free appliance credit benefit program", "appliance credit benefit available", "appliance credit benefits available", "our appliance credit benefit", "with appliance credit benefit", "appliance credit\u2013benefit", "appliance credit benefit for employees", "appliance credit benefits for employees", "appliance credit benefit for staff", "appliance credit benefits for staff", "appliance credit benefit for all staff", "appliance credit benefits for all staff", "appliance\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["appliance credit\u2014benefit", "appliance\u2014credit benefits", "appliance credit\u2014benefits", "appliance\u2013credit benefits", "appliance credit\u2013benefits", "appliance credit-benefits", "appliance-credit-benefits", "appliance credit-benefits program", "appliance-credit benefits program", "appliance credit benefit for all employees", "appliance credit benefits for all employees", "appliance-credit benefit program", "appliance-credit benefit plan", "appliance-credit benefits plan", "appliance credit benefit programs", "appliance credit benefits programs", "appliance credit benefits-program", "appliance\u2013credit benefit program", "appliance\u2014credit benefit program", "a appliance credit benefit program", "the appliance credit benefit program", "a appliance credit benefits program", "appliance\u2013credit\u2013benefit", "appliance\u2013credit\u2013benefits", "appliance\u2014credit\u2014benefit", "appliance credit benefit for team", "appliance credit benefits for team", "appliance credit benefit for the team", "appliance credit benefits for the team", "including appliance credit benefit", "including appliance credit benefits", "includes a appliance credit benefit", "includes the appliance credit benefit", "including a appliance credit benefit", "including the appliance credit benefit", "your appliance credit benefit", "appliance credit benefit packages", "appliance credit benefit plans", "appliance credit benefits packages", "appliance credit benefits plans", "appliance credit benefit for everyone", "appliance credit benefits for everyone", "appliance credit benefit for members", "appliance credit benefit for workers", "appliance\u2014credit\u2014benefits", "appliance credit benefit for colleagues", "appliance credit benefits for colleagues", "appliance credit benefit for teammates", "appliance credit benefits for teammates", "appliance credit benefits for workers", "appliance credit benefit for all workers", "appliance credit benefit for personnel", "appliance credit benefits for personnel", "appliance credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("appliance credit benefit.").must).toEqual(onlySql);
  expect(post("appliance  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
