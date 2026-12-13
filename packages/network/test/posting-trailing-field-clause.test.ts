import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);

test("a trailing sponsorship clause is not a must-have skill", () => {
  expect(post("sponsorship: yes").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("we sponsor visas")).toMatchObject({ must: [{ skill: "sql", level: 2 }], sponsors: true });
  expect(post("no visa sponsorship")).toMatchObject({ must: [{ skill: "sql", level: 2 }], sponsors: false });
});

test("a trailing timezone clause is not a must-have skill", () => {
  expect(post("timezone: EST")).toMatchObject({ must: [{ skill: "sql", level: 2 }], timezone: "America/New_York" });
  expect(post("Eastern Time")).toMatchObject({ must: [{ skill: "sql", level: 2 }], timezone: "America/New_York" });
});

test("a plain skill list is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
