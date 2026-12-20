import { expect, test } from "vitest";
import { careerGeo } from "../src/packs/career/rules.ts";

const world = { cfg: { cities: ["nyc"] } } as never;

test("career overlap is null for zero or one distinct member", () => {
  expect(careerGeo.overlap(world, [], 0, 3_600_000)).toBeNull();
  expect(careerGeo.overlap(world, ["a", "a"] as never, 0, 3_600_000)).toBeNull();
});

test("career overlap is null for a non-finite window", () => {
  expect(careerGeo.overlap(world, ["a", "b"] as never, Number.NaN, 3_600_000)).toBeNull();
  expect(careerGeo.overlap(world, ["a", "b"] as never, 0, Number.POSITIVE_INFINITY)).toBeNull();
});
