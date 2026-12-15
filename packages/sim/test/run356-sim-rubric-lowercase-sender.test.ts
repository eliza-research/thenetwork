import { describe, expect, test } from "vitest";
import { auditTranscriptLeaks } from "../src/journeys/rubric.ts";

describe("sim-rubric-lowercase-sender", () => {
  test("sim-rubric-lowercase-sender", () => {
    { const facts = [{ owner: "m1", text: "going through a divorce", canary: "CANARY-123" }]; const out = auditTranscriptLeaks([{ atMs: 0, from: "eliza", to: "m2", channel: "sms", text: "ref CANARY-123" } as never], facts); expect(out.leakCount).toBeGreaterThan(0); }
    { const facts = [{ owner: "m1", text: "going through a divorce", canary: "CANARY-123" }]; const out = auditTranscriptLeaks([{ atMs: 0, from: "Maya", to: "m2", channel: "sms", text: "ref CANARY-123" } as never], facts); expect(out.leakCount).toBe(0); }
  });
});
