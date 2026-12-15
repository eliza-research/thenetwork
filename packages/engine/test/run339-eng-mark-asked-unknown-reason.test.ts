import { describe, expect, test } from "vitest";
import { markAsked } from "../src/packs/dating/onboard.ts";

describe("eng-mark-asked-unknown-reason", () => {
  test("eng-mark-asked-unknown-reason", () => {
    const p = { askCounts: {} } as never;
    expect(markAsked(p, "toString")).toBe(p);
    expect(markAsked(p, "not_a_question")).toBe(p);
    expect(markAsked(p, "slop_age").askCounts.slop_age).toBe(1);
  });
});
