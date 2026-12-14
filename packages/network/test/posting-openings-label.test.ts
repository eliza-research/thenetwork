import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a labelled opening count after the label is read", () => {
  for (const label of ["openings: 2", "openings - 2", "number of openings: 2", "openings: two", "positions: 2", "roles: 2", "number of positions: 2"])
    expect(parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, ${label}, must have SQL`).openings).toBe(2);
});

test("an unlabelled posting is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL").openings).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, 2 openings, must have SQL").openings).toBe(2);
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, rather than openings: 2, must have SQL").openings).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, rather than positions: 2, must have SQL").openings).toBeUndefined();
});
