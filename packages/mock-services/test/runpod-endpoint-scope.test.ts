import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonPost(
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function jsonGet(url: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url);
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

describe("RunPod v2 GPU job endpoint scoping", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("status poll and cancel through another endpoint return 404 and change nothing", async () => {
    const gpuBase = `${mock.url}/mock/corp/gpu`;
    const run = await jsonPost(`${gpuBase}/v2/ep_A/run`, {
      input: { prompt: "hi" },
    });
    expect(run.status).toBe(201);
    const jobId = String(run.json.id);
    expect((run.json.job as Record<string, unknown>).endpointId).toBe("ep_A");

    const wrongStatus = await jsonGet(`${gpuBase}/v2/ep_B/status/${jobId}`);
    expect(wrongStatus.status).toBe(404);
    expect(wrongStatus.json.code).toBe("JOB_NOT_FOUND");

    const wrongCancel = await jsonPost(`${gpuBase}/v2/ep_B/cancel/${jobId}`, {});
    expect(wrongCancel.status).toBe(404);
    expect(wrongCancel.json.code).toBe("JOB_NOT_FOUND");

    const ownStatus = await jsonGet(`${gpuBase}/v2/ep_A/status/${jobId}`);
    expect(ownStatus.status).toBe(200);
    expect(ownStatus.json.status).toBe("IN_PROGRESS");

    const ownCancel = await jsonPost(`${gpuBase}/v2/ep_A/cancel/${jobId}`, {});
    expect(ownCancel.status).toBe(200);
    expect(ownCancel.json.status).toBe("CANCELLED");
  });

  it("a job created through /jobs keeps its endpointId for v2 routes", async () => {
    const gpuBase = `${mock.url}/mock/corp/gpu`;
    const run = await jsonPost(`${gpuBase}/jobs`, {
      provider: "runpod",
      endpointId: "ep_default",
      kind: "inference",
    });
    expect(run.status).toBe(201);
    const jobId = String(run.json.id);

    const wrongStatus = await jsonGet(`${gpuBase}/v2/other/status/${jobId}`);
    expect(wrongStatus.status).toBe(404);

    const ownStatus = await jsonGet(`${gpuBase}/v2/ep_default/status/${jobId}`);
    expect(ownStatus.status).toBe(200);
  });
});
