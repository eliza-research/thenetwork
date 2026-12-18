import { describe, expect, test } from "vitest";
import { shapeDelta } from "../src/shape.ts";

const deltaWithTruth = () => ({
  version: 1,
  clock: { now: 0 },
  truth: { archetype: "hidden", trueAge: 41 },
}) as unknown as Parameters<typeof shapeDelta>[0];

describe("shapeDelta hidden truth", () => {
  test("truth only travels to a full view with the truth lens on", () => {
    expect(shapeDelta(deltaWithTruth(), "full", false).truth).toBeUndefined();
    expect(shapeDelta(deltaWithTruth(), "counts", true).truth).toBeUndefined();
    expect(shapeDelta(deltaWithTruth(), "counts", false).truth).toBeUndefined();
    expect(shapeDelta(deltaWithTruth(), "full", true).truth).toEqual({ archetype: "hidden", trueAge: 41 });
  });

  test("shaping does not mutate the source delta", () => {
    const delta = deltaWithTruth();
    shapeDelta(delta, "counts", false);
    expect(delta.truth).toEqual({ archetype: "hidden", trueAge: 41 });
  });
});
