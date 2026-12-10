import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp video-avatar recording start", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a second recording start instead of resetting startedAt and re-emitting the webhook", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/video-avatar";

    const created = await post(`${base}/sessions`, {
      provider: "simli",
      purpose: "sales",
      disclosed: true,
    });
    expect(created.status).toBe(201);
    const session = created.json.session as Record<string, unknown>;
    const recordingPath = `${base}/sessions/${String(session.id)}/recording`;

    const started = await post(recordingPath, { recordingConsent: true });
    expect(started.status).toBe(200);
    const startedSession = started.json.session as Record<string, unknown>;
    expect(startedSession.recordingActive).toBe(true);
    const startedAt = startedSession.recordingStartedAtMs;
    expect(typeof startedAt).toBe("number");

    // Move simulated time so a repeat start that resets recordingStartedAtMs
    // (the base behaviour) is observable, not masked by a frozen clock.
    const advanced = await post("/_mock/clock", { advanceMs: 60_000 });
    expect(advanced.status).toBe(200);

    const repeated = await post(recordingPath, { recordingConsent: true });
    expect(repeated.status).toBe(409);
    expect(repeated.json.code).toBe("RECORDING_ALREADY_ACTIVE");

    const fetched = await fetch(`${mock.url}${base}/sessions/${String(session.id)}`);
    expect(fetched.status).toBe(200);
    const fetchedJson = (await fetched.json()) as Record<string, unknown>;
    const fetchedSession = fetchedJson.session as Record<string, unknown>;
    expect(fetchedSession.recordingActive).toBe(true);
    expect(fetchedSession.recordingStartedAtMs).toBe(startedAt);

    const sink = await fetch(`${mock.url}/_mock/state/webhooks-sink`);
    expect(sink.status).toBe(200);
    const sinkJson = (await sink.json()) as Record<string, unknown>;
    const recent = sinkJson.recent as Array<Record<string, unknown>>;
    const recordingStarted = recent.filter((e) =>
      String(e.path).includes("recording.started"),
    );
    expect(recordingStarted).toHaveLength(1);
  });
});
