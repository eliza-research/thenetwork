import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { calendarPreloadPath } from "../../../packages/core/src/generated/calendarFreeBusy.ts";
import { svcSign } from "../../../packages/core/src/svc/svc-auth.ts";
import {
  configureCloudAuthSecrets,
  setCloudCalendarBusy,
  startMockServices,
  type MockServicesServer,
} from "@vibestack/thenetwork";

describe("cloud-auth calendar free/busy preload busy clipping", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  const calendarSecret = "test-calendar-secret-0123456789abcdef";

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 16, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("clips busy intervals that straddle the coverage window instead of dropping them", async () => {
    const state = mock.registry.session("default");
    configureCloudAuthSecrets(state, { calendarSecret });

    const coverageStart = clock.now();
    const coverageEnd = coverageStart + 7 * 86_400_000;
    setCloudCalendarBusy(state, "m_clip_1", [
      { start: coverageStart - 1_800_000, end: coverageStart + 1_800_000 },
      { start: coverageStart + 3_600_000, end: coverageStart + 7_200_000 },
      { start: coverageEnd - 1_800_000, end: coverageEnd + 1_800_000 },
      { start: coverageEnd + 3_600_000, end: coverageEnd + 7_200_000 },
    ]);

    const nonce = "clip-nonce-1";
    const body = JSON.stringify({
      app: "ntwrk",
      personId: "p_clip_1",
      memberId: "m_clip_1",
      nonce,
      coverage: { start: coverageStart, end: coverageEnd },
    });
    const headers = await svcSign(calendarSecret, {
      method: "POST",
      path: calendarPreloadPath,
      id: `calendar-read:${nonce}`,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    const res = await fetch(`${mock.url}/cloud${calendarPreloadPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    expect(res.status).toBe(200);
    const reply = (await res.json()) as {
      observation: { busy: Array<{ start: number; end: number }> };
    };
    expect(reply.observation.busy).toEqual([
      { start: coverageStart, end: coverageStart + 1_800_000 },
      { start: coverageStart + 3_600_000, end: coverageStart + 7_200_000 },
      { start: coverageEnd - 1_800_000, end: coverageEnd },
    ]);
  });
});
