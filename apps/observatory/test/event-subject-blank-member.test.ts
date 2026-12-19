import { describe, expect, it } from "vitest";
import { describe as describeEvent, onTimeline, type EventRow } from "../src/events.ts";

const row = (memberId: string) => ({
  type: "member_joined", at: 0, payload: { memberId },
  actor_type: "member", actor_id: "m-1", object_type: null, object_id: null,
}) as unknown as EventRow;

describe("event subject with a blank payload memberId", () => {
  it("falls back to the member actor instead of an empty subject", () => {
    expect(describeEvent(row("")).memberId).toBe("m-1");
    expect(describeEvent(row("   ")).memberId).toBe("m-1");
    expect(onTimeline(row(""), "m-1", new Set())).toBe(true);
  });
  it("keeps a real payload memberId as before", () => {
    expect(describeEvent(row("m-3")).memberId).toBe("m-3");
  });
});
