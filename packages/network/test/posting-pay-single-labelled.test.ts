import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const pay = (text: string) => parsePosting("We're hiring a data analyst, " + text + ", remote");

test("a single labelled or yearly job pay reads as that pay", () => {
  expect(pay("salary $90k")).toMatchObject({ payMin: 90, payMax: 90 });
  expect(pay("salary: $90k")).toMatchObject({ payMin: 90, payMax: 90 });
  expect(pay("pay $90k")).toMatchObject({ payMin: 90, payMax: 90 });
  expect(pay("salary 90k")).toMatchObject({ payMin: 90, payMax: 90 });
  expect(pay("$90k per year")).toMatchObject({ payMin: 90, payMax: 90 });
  expect(pay("$90,000 annually")).toMatchObject({ payMin: 90, payMax: 90 });
});

test("existing job pay readings are unchanged", () => {
  expect(pay("$90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("bonus $90k").payMin).toBeUndefined();
  expect(pay("salary $45/hr").payMin).toBeUndefined();
  expect(pay("up to $120k").payMin).toBeUndefined();
  expect(pay("up to $120k per year").payMin).toBeUndefined();
  expect(pay("salary up to $120k per year").payMin).toBeUndefined();
});
