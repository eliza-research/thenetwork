import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a pay range refused after it is named is not the posting pay", () => {
  const wont = parsePosting("We're hiring a designer, $100k-$120k won't work, $150k-$170k, remote");
  expect([wont.payMin, wont.payMax]).toEqual([150, 170]);
  const option = parsePosting("We're hiring a designer, $100k-$120k is not an option, $150k-$170k, remote");
  expect([option.payMin, option.payMax]).toEqual([150, 170]);
  const lone = parsePosting("We're hiring a designer, $100k-$120k won't work, remote");
  expect(lone.payMin).toBeUndefined();
});

test("a stated pay range is unchanged", () => {
  const d = parsePosting("We're hiring a designer, $100k-$120k, remote");
  expect([d.payMin, d.payMax]).toEqual([100, 120]);
  const works = parsePosting("We're hiring a designer, $100k-$120k works, remote");
  expect([works.payMin, works.payMax]).toEqual([100, 120]);
});
