import { describe, expect, test } from "vitest";
import { auditTranscriptLeaks } from "../src/journeys/rubric.ts";

describe("sim-audit-sender-case", () => {
  test("sim-audit-sender-case", () => {
    const facts = [{ owner: "m1", text: "private fact", canary: "ZQ4821ORCHID" }];
    const turn = { atMs: 0, from: "network", to: "m2", channel: "imessage_sms", text: "note ZQ4821ORCHID here" } as never;
    expect(auditTranscriptLeaks([turn], facts).leakCount).toBeGreaterThan(0);
    const memberTurn = { atMs: 0, from: "m1", to: "m2", channel: "imessage_sms", text: "note ZQ4821ORCHID here" } as never;
    expect(auditTranscriptLeaks([memberTurn], facts).leakCount).toBe(0);
  });
});
