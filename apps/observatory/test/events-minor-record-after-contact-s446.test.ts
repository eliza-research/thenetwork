import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (type: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ type, at: 0, payload, ...extra }) as never;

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
  test("a member carried only by object_id is still named, and the counterpart is named and kept", () => {
    const ev = describeEvent(row("minor_after_contact", { by: "a30" }, { object_type: "member", object_id: "m2" }));
    expect(ev.text).toContain("m2");
    expect(ev.text).toContain("a30");
    expect(ev.detail?.by).toBe("a30");
    const rec = describeEvent(row("minor_record", {}, { object_type: "member", object_id: "m3" }));
    expect(rec.text).toContain("m3");
  });
});
