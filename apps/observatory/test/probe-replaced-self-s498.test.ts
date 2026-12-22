import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_replaced", at: 0, payload }) as never;
describe("probe replacement in event line", () => {
  test("a member swapped for themselves is no substitute, not a swap", () => {
    const e = describeEvent(row({ out: "m1", in: "m1" }), id => ({ m1: "Ana" })[id] ?? id);
    expect(e.text).toBe("Ana left; the group goes on with no substitute");
  });
  test("a real substitute is still stated as a swap", () => {
    const e = describeEvent(row({ out: "m1", in: "m2" }), id => ({ m1: "Ana", m2: "Ben" })[id] ?? id);
    expect(e.text).toBe("Swapped Ana for Ben");
  });
});
