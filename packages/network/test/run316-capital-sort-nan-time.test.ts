import { describe, expect, test } from "vitest";
import { sortCapitalEventsForReplay } from "../src/capital.ts";

describe("capital-sort-nan-time", () => {
  test("capital-sort-nan-time", () => {
    const sorted = sortCapitalEventsForReplay([{ id: "bad", t: Number.NaN, type: "organized" }, { id: "good", t: 5, type: "organized" }] as never);
    expect(sorted.map(e => e.id)).toEqual(["good", "bad"]);
  });
});
