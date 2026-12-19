import { describe, expect, test } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const DAY = 86_400_000;
const meeting = (id: string, ids: string[], at: number) => ({
  id, source: "engine", state: "COMPLETED", participants: ids,
  status: Object.fromEntries(ids.map(x => [x, "attended"])),
  enjoyment: Object.fromEntries(ids.map(x => [x, 0.9])),
  meetingAt: at, updatedAt: at, createdAt: at,
});

describe("scorecard repeat edges", () => {
  test("a separator inside one member id does not forge another pair's repeat meeting", () => {
    const input = {
      now: 200 * DAY, start: 0, members: [], messages: [], requests: [],
      opps: [
        meeting("m1", ["a|b", "c"], 10 * DAY),
        meeting("m2", ["a", "b|c"], 11 * DAY),
        meeting("m3", ["a|b", "c"], 12 * DAY),
      ],
      invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0,
      minorContacts: null, leaks: null,
    } as unknown as ScoreInput;
    const metric = scorecard(input).find(m => m.key === "repeat_edges");
    // Two distinct positive first pairs; only the first pair truly met again.
    expect(metric).toMatchObject({ value: 0.5, n: 2 });
  });
});
