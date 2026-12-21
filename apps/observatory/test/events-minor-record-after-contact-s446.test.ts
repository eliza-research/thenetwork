import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (type: string, payload: Record<string, unknown> = {}) => ({ type, at: 0, payload }) as never;

describe("minor safety events in event lines", () => {
  test("a staff age correction to under 18 is named and warned, not a bare kind", () => {
    const ev = describeEvent(row("minor_record", { memberId: "m1" }));
    expect(ev.text).toContain("m1");
    expect(ev.text).toContain("under 18");
    expect(ev.severity).toBe("warn");
  });
  test("under 18 found after contact is bad severity, with or without a member id", () => {
    expect(describeEvent(row("minor_after_contact", { memberId: "m2" })).severity).toBe("bad");
    const bare = describeEvent(row("minor_after_contact"));
    expect(bare.text).toContain("after contact");
    expect(bare.severity).toBe("bad");
  });
});
