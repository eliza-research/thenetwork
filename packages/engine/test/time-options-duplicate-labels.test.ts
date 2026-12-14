import { describe, expect, test } from "vitest";
import { timeOptionsPhrase } from "../src/attention.ts";

const at = (hour: number) => ({ start: Date.UTC(2026, 0, 5, hour), end: Date.UTC(2026, 0, 5, hour + 1) });

describe("timeOptionsPhrase repeated slots", () => {
  test("a repeated slot reads once", () => {
    expect(timeOptionsPhrase([at(19), at(19)], "UTC")).toBe(timeOptionsPhrase([at(19)], "UTC"));
    expect(timeOptionsPhrase([at(19), at(20), at(19)], "UTC")).toBe(timeOptionsPhrase([at(19), at(20)], "UTC"));
  });

  test("distinct slots still list in order", () => {
    const phrase = timeOptionsPhrase([at(19), at(20), at(21)], "UTC");
    expect(phrase).toContain(" or ");
    expect(phrase.split(" or ")).toHaveLength(2);
    expect(timeOptionsPhrase([at(19)], "UTC")).not.toContain(" or ");
  });
});
