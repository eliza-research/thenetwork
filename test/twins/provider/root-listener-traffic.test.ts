import { expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { DELIVER_PATH } from "../../../packages/core/src/svc/contract.ts";
import { svcSign } from "../../../packages/core/src/svc/svc-auth.ts";
import { bootSimulationMode } from "@vibestack/thenetwork/sim-mode.ts";
import type { MockTrafficEntry } from "@vibestack/thenetwork/traffic.ts";

test("dedicated R2 and Cloud origins report each handled request without private traffic details", async () => {
  const clock = new SimClock(Date.UTC(2026, 10, 15, 16));
  const sim = await bootSimulationMode({ clock, installGlobalFetch: false });
  const seen: MockTrafficEntry[] = [];
  const unsubscribe = sim.mock.traffic.subscribe(entry => seen.push(entry));
  try {
    const key = `${sim.r2Endpoint}/private-bucket/private-object?versionId=private-version`;
    const headers = { "x-mock-session": "photos", "x-private": "private-header" };
    expect((await fetch(key, { method: "PUT", headers, body: "private-bytes" })).status).toBe(200);
    const read = await fetch(key, { headers });
    expect(await read.text()).toBe("private-bytes");

    const id = "private-delivery";
    const body = JSON.stringify({ id, text: "private-body" });
    const signature = await svcSign(sim.env.SERVICE_TURN_SECRET!, {
      method: "POST", path: DELIVER_PATH, id, body, nowS: Math.floor(clock.now() / 1000),
    });
    const sent = await fetch(sim.cloudOrigin + DELIVER_PATH, {
      method: "POST", body, headers: { ...signature, "x-vibestack-namespace": "delivery", "x-mock-session": "fallback" },
    });
    expect(await sent.json()).toMatchObject({ ok: true });
    expect((await fetch(sim.cloudOrigin + DELIVER_PATH, { method: "POST", body })).status).toBe(401);
    expect((await fetch(sim.cloudOrigin + "/unknown")).status).toBe(404);

    const common = { simTimeMs: clock.now(), latencyMs: expect.any(Number), requestSummary: {}, responseSummary: {} };
    expect(seen).toEqual([
      { ...common, seq: 1, sessionId: "photos", service: "s3", method: "PUT", path: "/s3/", status: 200 },
      { ...common, seq: 2, sessionId: "photos", service: "s3", method: "GET", path: "/s3/", status: 200 },
      { ...common, seq: 3, sessionId: "delivery", service: "cloud_auth", method: "POST", path: "/cloud/", status: 200 },
      { ...common, seq: 4, sessionId: "default", service: "cloud_auth", method: "POST", path: "/cloud/", status: 401 },
      { ...common, seq: 5, sessionId: "default", service: "cloud_auth", method: "GET", path: "/cloud/", status: 404 },
    ]);
    expect(sim.mock.traffic.query()).toEqual(seen);
  } finally {
    unsubscribe();
    await sim.stop(true);
  }
});

test("shared R2 and Cloud routes still report exactly one entry per request", async () => {
  const sim = await bootSimulationMode({ rootListeners: false, installGlobalFetch: false });
  try {
    expect((await fetch(`${sim.r2Endpoint}/${sim.env.R2_BUCKET}/example`)).status).toBe(400);
    expect((await fetch(sim.cloudOrigin + DELIVER_PATH, { method: "POST" })).status).toBe(401);
    expect(sim.mock.traffic.query().map(({ service, status }) => [service, status])).toEqual([
      ["s3", 400], ["cloud_auth", 401],
    ]);
  } finally {
    await sim.stop(true);
  }
});
