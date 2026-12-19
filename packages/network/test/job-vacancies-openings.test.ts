import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.js";

test("reads vacancy and vacancies as labeled opening counts", () => {
  expect(parsePosting("We're hiring a data analyst, 2 vacancies, $90k-$120k, remote")).toMatchObject({
    title: "data analyst",
    openings: 2,
    payMin: 90,
    payMax: 120,
    mode: "remote",
  });
  expect(parsePosting("We're hiring a data analyst, 1 vacancy, $90k-$120k, remote")).toMatchObject({
    openings: 1,
  });
});
