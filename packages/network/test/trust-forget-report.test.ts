import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("Trust.forget", () => {
  test("deleting a reporter also deletes the points their corroborating report added", () => {
    const trust = new Trust();
    expect(trust.report("target", "first", 0, { met: true })).toBe(0);
    expect(trust.report("target", "second", 1, { met: true })).toBe(3);
    expect(trust.get("target")).toMatchObject({ score: 3, level: "watch" });

    trust.forget("second");

    expect(trust.get("target").score).toBe(0);
    expect(trust.level("target")).toBe("ok");
    expect(trust.get("target").events).toEqual([]);
    expect([...trust.get("target").reportsFrom]).toEqual(["first"]);
  });

  test("forgetting one reporter keeps points from other signals", () => {
    const trust = new Trust();
    trust.add("target", 0, "staff_hold", 2);
    trust.report("target", "first", 1, { met: true });
    expect(trust.get("target")).toMatchObject({ score: 5, level: "watch" });

    trust.forget("first");

    expect(trust.get("target").score).toBe(2);
    expect(trust.level("target")).toBe("ok");
    expect(trust.get("target").events.map(e => e.kind)).toEqual(["staff_hold"]);
  });
});
