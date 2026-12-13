import { describe, expect, it } from "vitest";
import { summarizeCorpVideoAvatarState } from "../src/services/corp-video-avatar.ts";
describe("corp video summary copies", () => {
  it("mutating the summary does not rewrite stored state", () => {
    const session = { id: "s1", transcript: [{ id: "t1" }], toolCalls: [] as unknown[] };
    const state = { corp: { videoAvatar: { sessions: new Map([["s1", session]]), totalMeteredCostCents: 0, rejectedAttempts: [{ code: "X" }] } } };
    const summary = summarizeCorpVideoAvatarState(state as never) as { sessions: Array<{ transcript: unknown[] }>; rejectedAttempts: unknown[] };
    summary.sessions[0]!.transcript.push({ id: "evil" });
    summary.rejectedAttempts.length = 0;
    expect(session.transcript).toHaveLength(1);
    expect(state.corp.videoAvatar.rejectedAttempts).toHaveLength(1);
  });
});
