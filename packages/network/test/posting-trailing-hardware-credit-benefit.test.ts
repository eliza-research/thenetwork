import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hardware credit benefit", "hardware credit benefit program", "hardware credit provided benefit", "hardware credit allowance benefit", "hardware credit stipend benefit", "hardware credit coverage benefit", "hardware credit perk benefit program", "hardware credit access benefit program", "hardware credit benefit provided", "employee hardware credit benefit", "hardware credit benefit program provided", "hardware credit benefits", "hardware credit benefit included", "hardware credit benefit package", "includes hardware credit benefit", "free hardware credit benefit", "hardware credit benefit-program", "hardware-credit benefit-program", "hardware credit benefit plan", "hardware credit benefit offered", "hardware credit benefits program", "hardware credit-benefit", "hardware-credit benefit", "hardware-credit-benefit", "hardware credit-benefit program", "hardware credit benefits package", "employee hardware credit benefits", "hardware credit benefits included", "hardware-credit benefits", "hardware credit benefits plan", "hardware credit benefits offered", "includes hardware credit benefits", "free hardware credit benefits", "a hardware credit benefit", "the hardware credit benefit", "(hardware credit benefit)", "hardware credit benefit?", "hardware credit benefit:", "hardware\u2013credit benefit", "a hardware credit benefits", "the hardware credit benefits", "free hardware credit benefits program", "includes hardware credit benefit program", "free hardware credit benefit program", "hardware credit benefit available", "hardware credit benefits available", "our hardware credit benefit", "with hardware credit benefit", "hardware credit\u2013benefit", "hardware credit benefit for employees", "hardware credit benefits for employees", "hardware credit benefit for team members", "hardware credit benefit for colleagues", "hardware credit benefits for colleagues", "hardware credit benefit for teammates", "hardware credit benefits for teammates", "hardware credit benefits for workers", "hardware credit benefit for all workers", "hardware credit benefit for personnel", "hardware credit benefits for personnel", "hardware credit benefits for all workers", "hardware credit benefits for all members", "hardware credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hardware credit benefit for staff", "hardware credit benefits for staff", "hardware credit benefit for all staff", "hardware credit benefits for all staff", "hardware\u2014credit benefit", "hardware credit\u2014benefit", "hardware\u2014credit benefits", "hardware credit\u2014benefits", "hardware\u2013credit benefits", "hardware credit\u2013benefits", "hardware credit-benefits", "hardware-credit-benefits", "hardware credit-benefits program", "hardware-credit benefits program", "hardware credit benefit for all employees", "hardware credit benefits for all employees", "hardware-credit benefit program", "hardware-credit benefit plan", "hardware-credit benefits plan", "hardware credit benefit programs", "hardware credit benefits programs", "hardware credit benefits-program", "hardware\u2013credit benefit program", "hardware\u2014credit benefit program", "a hardware credit benefit program", "the hardware credit benefit program", "a hardware credit benefits program", "hardware\u2013credit\u2013benefit", "hardware\u2013credit\u2013benefits", "hardware\u2014credit\u2014benefit", "hardware credit benefit for team", "hardware credit benefits for team", "hardware credit benefit for the team", "hardware credit benefits for the team", "including hardware credit benefit", "including hardware credit benefits", "includes a hardware credit benefit", "includes the hardware credit benefit", "including a hardware credit benefit", "including the hardware credit benefit", "your hardware credit benefit", "hardware credit benefit packages", "hardware credit benefit plans", "hardware credit benefits packages", "hardware credit benefits plans", "hardware credit benefit for everyone", "hardware credit benefits for everyone", "hardware credit benefit for members", "hardware credit benefit for workers", "hardware\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hardware credit benefit.").must).toEqual(onlySql);
  expect(post("hardware  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
