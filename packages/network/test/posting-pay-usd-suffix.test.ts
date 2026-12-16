import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const pay = (text: string) => parsePosting("We're hiring a data analyst, " + text + ", remote");

test("a pay range with a USD suffix on each amount reads as pay", () => {
  expect(pay("90k USD to 120k USD")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("$90k USD-$120k USD")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("90,000 USD to 120,000 USD")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("90000 USD to 120000 USD")).toMatchObject({ payMin: 90, payMax: 120 });
});

test("existing pay ranges and other currencies are unchanged", () => {
  expect(pay("$90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("USD $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(pay("90k EUR to 120k EUR").payMin).toBeUndefined();
});
