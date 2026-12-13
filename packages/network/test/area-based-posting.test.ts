import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("an area-based posting is read as that area", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn-based, hybrid, must have SQL"))
    .toMatchObject({ area: "brooklyn", city: "nyc" });
  expect(parsePosting("hiring a data analyst, $90k-$120k, Manhattan-based, hybrid, must have SQL"))
    .toMatchObject({ area: "manhattan", city: "nyc" });
});

test("an area-based gig is read as that area", () => {
  expect(parseGigPosting("need a Brooklyn-based mover, $50/hr, Saturday"))
    .toMatchObject({ area: "brooklyn", city: "nyc" });
});

test("a spelled-out area is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL"))
    .toMatchObject({ area: "brooklyn", city: "nyc" });
});
