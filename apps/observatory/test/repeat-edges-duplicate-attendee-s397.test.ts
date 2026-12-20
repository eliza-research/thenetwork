import { describe, expect, test } from "vitest";
import { scorecard } from "../src/health.ts";

const DAY = 86_400_000;
const meeting = (id: string, t: number, participants: string[]) => ({
  id, source: "engine", state: "COMPLETED", participants,
  status: Object.fromEntries(participants.map(p => [p, "attended"])),
  enjoyment: Object.fromEntries(participants.map(p => [p, 0.9])),
  meetingAt: t, updatedAt: t, createdAt: t - DAY,
});

describe("scorecard repeat edges", () => {
  test("a duplicated attendee does not invent a self-pair repeat edge", () => {
    const now = Date.UTC(2026, 0, 90);
    const metrics = scorecard({
      now, start: now - 90 * DAY, members: [], messages: [], requests: [],
      opps: [meeting("o1", now - 30 * DAY, ["a", "a", "b"]), meeting("o2", now - 10 * DAY, ["a", "b", "b"])],
      invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0,
      minorContacts: null, leaks: null,
    } as never);
    const repeat = metrics.find(m => m.key === "repeat_edges")!;
    expect(repeat.n).toBe(1);
    expect(repeat.value).toBe(1);
  });
});
