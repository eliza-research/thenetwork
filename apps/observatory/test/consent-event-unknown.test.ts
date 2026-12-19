import { describe as suite, expect, test } from "vitest";
import { describe } from "../src/events.ts";
import type { EventRow } from "@thenetwork/network/service/event-rows";

const row = (type: string, on?: unknown): EventRow => ({
  at: 0, actor_type: "member", actor_id: "sam", type,
  object_type: null, object_id: null, payload: on === undefined ? {} : { on },
});

suite("describe consent events", () => {
  test("a consent event without a recorded on/off is not read as consent given", () => {
    expect(describe(row("calendar_consent"))).toMatchObject({ text: "Calendar free/busy: consent state unknown" });
    expect(describe(row("weekly_checkin_consent"))).toMatchObject({ text: "Weekly check-in: consent state unknown" });
    expect(describe(row("calendar_consent", "yes"))).toMatchObject({ text: "Calendar free/busy: consent state unknown" });
  });

  test("recorded on and off keep their labels", () => {
    expect(describe(row("calendar_consent", true)).text).toContain("consent recorded");
    expect(describe(row("calendar_consent", false)).text).toContain("turned off");
    expect(describe(row("weekly_checkin_consent", true)).text).toContain("Weekly check-in on");
    expect(describe(row("weekly_checkin_consent", false)).text).toContain("turned off");
  });
});
