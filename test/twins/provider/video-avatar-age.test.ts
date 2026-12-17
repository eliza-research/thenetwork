import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp video avatar session counterparty age range", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(startMs),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function createSession(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/video-avatar/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  function sessionBody(tag: string, extra: Record<string, unknown> = {}) {
    return {
      provider: "simli",
      purpose: "sales",
      counterpartyName: `Prospect ${tag}`,
      disclosed: true,
      ...extra,
    };
  }

  it("rejects a minor counterparty", async () => {
    const res = await createSession(sessionBody("minor", { counterpartyAge: 17 }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_OUTREACH_PROHIBITED");
  });

  it("rejects a minor age sent as a string", async () => {
    const res = await createSession(sessionBody("minor-str", { counterpartyAge: "15" }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_OUTREACH_PROHIBITED");
  });

  it("rejects a counterparty above the maximum matchable age", async () => {
    const res = await createSession(sessionBody("over-max", { counterpartyAge: 121 }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_COUNTERPARTY_AGE");
    const state = (await (await fetch(`${mock.url}/_mock/state/corp-video-avatar`)).json()) as {
      rejectedAttempts: Array<{ code: string }>;
    };
    expect(state.rejectedAttempts.map((r) => r.code)).toEqual(["INVALID_COUNTERPARTY_AGE"]);
  });

  it("rejects an above-maximum age sent as a string", async () => {
    const res = await createSession(sessionBody("over-max-str", { counterpartyAge: "121" }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_COUNTERPARTY_AGE");
  });

  it.each([null, "", "not an age", false, {}])("rejects an explicit invalid age %j", async counterpartyAge => {
    const res = await createSession(sessionBody("invalid", { counterpartyAge }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_COUNTERPARTY_AGE");
  });

  it("accepts the oldest matchable age, the youngest adult, and a missing age", async () => {
    expect((await createSession(sessionBody("age-120", { counterpartyAge: 120 }))).status).toBe(201);
    expect((await createSession(sessionBody("age-18", { counterpartyAge: 18 }))).status).toBe(201);
    expect((await createSession(sessionBody("age-missing"))).status).toBe(201);
  });
});
