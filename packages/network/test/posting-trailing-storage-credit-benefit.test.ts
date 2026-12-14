import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["storage credit benefit", "storage credit benefit program", "storage credit provided benefit", "storage credit allowance benefit", "storage credit stipend benefit", "storage credit coverage benefit", "storage credit perk benefit program", "storage credit access benefit program", "storage credit benefit provided", "employee storage credit benefit", "storage credit benefit program provided", "storage credit benefits", "storage credit benefit included", "storage credit benefit package", "includes storage credit benefit", "free storage credit benefit", "storage credit benefit-program", "storage-credit benefit-program", "storage credit benefit plan", "storage credit benefit offered", "storage credit benefits program", "storage credit-benefit", "storage-credit benefit", "storage-credit-benefit", "storage credit-benefit program", "storage credit benefits package", "employee storage credit benefits", "storage credit benefits included", "storage-credit benefits", "storage credit benefits plan", "storage credit benefits offered", "includes storage credit benefits", "free storage credit benefits", "a storage credit benefit", "the storage credit benefit", "(storage credit benefit)", "storage credit benefit?", "storage credit benefit:", "storage credit benefits program provided", "storage\u2013credit benefit", "a storage credit benefits", "the storage credit benefits", "free storage credit benefits program", "includes storage credit benefit program", "free storage credit benefit program", "storage credit benefit available", "storage credit benefits available", "employee storage credit benefits program", "our storage credit benefit", "with storage credit benefit", "storage credit\u2013benefit", "storage credit benefit for employees", "storage credit benefits for employees", "storage credit benefit for all employees", "storage credit benefit for staff", "storage credit benefits for staff", "storage credit benefit for all staff", "storage credit benefits for all staff", "storage\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["storage credit\u2014benefit", "storage\u2014credit benefits", "storage credit\u2014benefits", "storage\u2013credit benefits", "storage credit\u2013benefits", "storage credit-benefits", "storage-credit-benefits", "storage credit-benefits program", "storage-credit benefits program", "storage credit benefits for all employees", "storage-credit benefit program", "storage-credit benefit plan", "storage-credit benefits plan", "storage credit benefit programs", "storage credit benefits programs", "storage credit benefits-program", "storage\u2013credit benefit program", "storage\u2014credit benefit program", "a storage credit benefit program", "the storage credit benefit program", "a storage credit benefits program", "storage\u2013credit\u2013benefit", "storage\u2013credit\u2013benefits", "storage\u2014credit\u2014benefit", "storage credit benefit for team", "storage credit benefits for team", "storage credit benefit for the team", "storage credit benefits for the team", "including storage credit benefit", "including storage credit benefits", "includes a storage credit benefit", "includes the storage credit benefit", "including a storage credit benefit", "including the storage credit benefit", "your storage credit benefit", "storage credit benefit packages", "storage credit benefit plans", "storage credit benefits packages", "storage credit benefits plans", "storage credit benefit for everyone", "storage credit benefits for everyone", "storage credit benefit for members", "storage credit benefit for workers", "storage\u2014credit\u2014benefits", "storage credit benefit for team members", "storage credit benefits for team members", "storage credit benefit for colleagues", "storage credit benefits for colleagues", "storage credit benefit for teammates", "storage credit benefits for teammates", "storage credit benefits for workers", "storage credit benefit for all workers", "storage credit benefit for personnel", "storage credit benefits for personnel", "storage credit benefits for all workers", "storage credit benefit for all teammates", "storage credit benefit for all personnel", "storage credit benefits for all members", "storage credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("storage credit benefit.").must).toEqual(onlySql);
  expect(post("storage  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
