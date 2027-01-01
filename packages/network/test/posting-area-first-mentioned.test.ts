import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("the first mentioned area is the posting area", () => {
  expect(parsePosting("hiring a data analyst in Queens, Brooklyn team, $70k-$90k, remote").area).toBe("queens");
  expect(parsePosting("hiring a data analyst in the Bronx, Manhattan team, $70k-$90k, remote").area).toBe("bronx");
  expect(parsePosting("hiring a data analyst, not in Brooklyn, in Queens, $70k-$90k, onsite").area).toBe("queens");
});

test("a single mentioned area is unchanged", () => {
  expect(parsePosting("hiring a data analyst in Brooklyn, $70k-$90k, remote")).toMatchObject({ area: "brooklyn", city: "nyc" });
  expect(parsePosting("hiring a data analyst in Queens, $70k-$90k, remote")).toMatchObject({ area: "queens", city: "nyc" });
});
