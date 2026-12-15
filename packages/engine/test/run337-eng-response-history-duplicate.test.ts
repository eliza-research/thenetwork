import { describe, expect, test } from "vitest";
import { responseHistory } from "../src/world.ts";

describe("eng-response-history-duplicate", () => {
  test("eng-response-history-duplicate", () => {
    const rows = [{ at: 10, acceptedBy: ["a", "a", "b"], declinedBy: ["b"], noResponse: ["c", "c"] }, { at: NaN, acceptedBy: ["d"] }] as never[];
    const out = responseHistory(rows, 100);
    expect(out.get("a" as never)).toEqual({ yes: 1, n: 1 });
    expect(out.get("b" as never)).toEqual({ yes: 0, n: 1 });
    expect(out.get("c" as never)).toEqual({ yes: 0, n: 1 });
    expect(out.has("d" as never)).toBe(false);
    expect(responseHistory(rows, NaN).size).toBe(0);
  });
});
