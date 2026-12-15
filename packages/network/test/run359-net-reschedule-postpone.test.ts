import { describe, expect, test } from "vitest";
import { parseNaturalRescheduleRequest } from "../src/rescheduling.ts";

describe("net-reschedule-postpone", () => {
  test("net-reschedule-postpone", () => {
    const cmd = parseNaturalRescheduleRequest("postpone Thursday to Friday at 7", { now: Date.UTC(2026, 11, 14, 17, 0, 0) });
    expect(cmd?.kind).toBe("request");
    expect(cmd && cmd.proposedAt > cmd.originalAt).toBe(true);
  });
});
