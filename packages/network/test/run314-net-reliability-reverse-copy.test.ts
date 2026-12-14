import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-reverse-copy", () => {
  test("net-reliability-reverse-copy", () => {
    const before = { noShows: 1, strikes: 2, completedSinceLastNoShow: 0, provisionalNoShow: false } as never;
    const after = recordReliabilityChange(before, "reverse_provisional_no_show");
    expect(after).not.toBe(before);
    expect(after).toEqual(before);
  });
});
