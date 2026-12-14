import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a level marker is not the posting title", () => {
  const lead = parsePosting("hiring a level 3 data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL");
  expect(lead.title).toBe("data analyst");
  expect(lead.seniority).toBe(3);
  const trail = parsePosting("hiring a data analyst level 3, $90k-$120k, hybrid in Brooklyn, must have SQL");
  expect(trail.title).toBe("data analyst");
  expect(trail.seniority).toBe(3);
  const l3 = parsePosting("hiring an L3 data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL");
  expect(l3.title).toBe("data analyst");
  expect(l3.seniority).toBe(3);
  const hyphen = parsePosting("hiring a level-3 data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL");
  expect(hyphen.title).toBe("data analyst");
  expect(hyphen.seniority).toBe(3);
});

test("a plain title is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL").title).toBe("data analyst");
  expect(parsePosting("hiring a senior data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL").title).toBe("senior data analyst");
});
