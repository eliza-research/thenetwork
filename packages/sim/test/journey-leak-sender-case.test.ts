import { describe, expect, test } from "vitest";
import { auditTranscriptLeaks, type JourneyTranscriptTurn } from "../src/journeys/rubric.ts";

const facts = [{ owner: "p2", text: "purple kayak launch code" }];
const turn = (from: string): JourneyTranscriptTurn => ({
  atMs: 0, from, to: "p1", channel: "imessage_sms", text: "purple kayak launch code",
});

describe("auditTranscriptLeaks sender reading", () => {
  test("a padded or lowercase Network sender is still audited", () => {
    expect(auditTranscriptLeaks([turn("Network")], facts).leakCount).toBeGreaterThan(0);
    expect(auditTranscriptLeaks([turn(" network ")], facts).leakCount).toBeGreaterThan(0);
    expect(auditTranscriptLeaks([turn("ELIZA")], facts).leakCount).toBeGreaterThan(0);
  });

  test("a member saying their own fact is not the Network leaking it", () => {
    expect(auditTranscriptLeaks([turn("p2")], facts).leakCount).toBe(0);
  });
});
