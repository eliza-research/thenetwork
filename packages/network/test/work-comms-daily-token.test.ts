import { describe, expect, test } from "vitest";
import { videoMeetingTransportFromEnv } from "../service/work-comms.ts";

const CLOCK = { now: () => Date.UTC(2026, 11, 22, 12, 0, 0) };
const DAILY_ENV = {
  DAILY_API_KEY: "test-daily-key",
  VIDEO_MEETING_API_URL: "https://api.daily.co/v1/rooms",
};

describe("Daily.co private meeting token fail-closed handling", () => {
  test("fails closed with meeting_token_failed on create() when /meeting-tokens returns HTTP error, empty token, or rejects", async () => {
    const cases: Array<{ name: string; tokenHandler: () => Promise<Response> }> = [
      {
        name: "http 500",
        tokenHandler: async () => new Response("upstream error", { status: 500 }),
      },
      {
        name: "empty token payload",
        tokenHandler: async () => new Response(JSON.stringify({ token: "   " }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      },
      {
        name: "network error",
        tokenHandler: async () => {
          throw new Error("socket hang up");
        },
      },
    ];

    for (const tc of cases) {
      const fetchMock: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/meeting-tokens")) return tc.tokenHandler();
        return new Response(
          JSON.stringify({ name: "ntwrk-opp1", url: "https://org.daily.co/ntwrk-opp1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      const transport = videoMeetingTransportFromEnv(DAILY_ENV, CLOCK, fetchMock)!;
      const res = await transport.create({
        oppId: "opp1",
        app: "career",
        candidateId: "cand_1",
        managerId: "mgr_1",
        title: "Intro call",
        startAt: CLOCK.now() + 3_600_000,
        durationMinutes: 30,
      });
      expect(res, tc.name).toEqual({ ok: false, error: "meeting_token_failed" });
    }
  });

  test("fails closed on already-exists create() and update() when /meeting-tokens fails, and returns tokenized URL on success", async () => {
    let failToken = true;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/meeting-tokens")) {
        if (failToken) return new Response("rate limited", { status: 429 });
        return new Response(JSON.stringify({ token: "tok_secret_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/rooms")) {
        return new Response(JSON.stringify({ info: "Room already exists" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ name: "ntwrk-opp2", url: "https://org.daily.co/ntwrk-opp2" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const transport = videoMeetingTransportFromEnv(DAILY_ENV, CLOCK, fetchMock)!;
    const alreadyExistsFailed = await transport.create({
      oppId: "opp2",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      title: "Follow-up",
      startAt: CLOCK.now() + 3_600_000,
      durationMinutes: 30,
    });
    expect(alreadyExistsFailed).toEqual({ ok: false, error: "meeting_token_failed" });

    const updateFailed = await transport.update!({
      oppId: "opp2",
      meetingId: "ntwrk-opp2",
      title: "Follow-up rescheduled",
      startAt: CLOCK.now() + 7_200_000,
    });
    expect(updateFailed).toEqual({ ok: false, error: "meeting_token_failed" });

    failToken = false;
    const okUpdate = await transport.update!({
      oppId: "opp2",
      meetingId: "ntwrk-opp2",
      title: "Follow-up rescheduled",
      startAt: CLOCK.now() + 7_200_000,
    });
    expect(okUpdate).toEqual({
      ok: true,
      id: "ntwrk-opp2",
      url: "https://org.daily.co/ntwrk-opp2?t=tok_secret_123",
    });
  });
});
