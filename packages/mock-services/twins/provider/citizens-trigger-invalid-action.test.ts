import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

type TriggerPayload = {
  ok: boolean;
  error?: string;
  citizenId?: string;
  action?: string;
  citizen?: {
    citizenId: string;
    state: {
      convertedMemberId?: string;
      timeline: Array<{ action: string; detail?: Record<string, unknown> }>;
    };
  };
};

type CitizensListPayload = {
  ok: boolean;
  citizens: Array<{ citizenId: string }>;
};

async function postTrigger(
  server: MockServicesServer,
  citizenId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: TriggerPayload }> {
  const res = await fetch(`${server.url}/__control/citizens/${citizenId}/trigger`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as TriggerPayload };
}

async function getCitizen(server: MockServicesServer, citizenId: string): Promise<TriggerPayload["citizen"]> {
  const res = await fetch(`${server.url}/__control/citizens/${citizenId}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { citizen: TriggerPayload["citizen"] }).citizen;
}

describe("citizens trigger action validation", () => {
  let server: MockServicesServer;
  let citizenId: string;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const listRes = await fetch(`${server.url}/__control/citizens?limit=5`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as CitizensListPayload;
    citizenId = list.citizens[0]!.citizenId;
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("rejects an unknown trigger action instead of reporting success", async () => {
    const before = await getCitizen(server, citizenId);
    const timelineBefore = before!.state.timeline.length;
    const { status, json } = await postTrigger(server, citizenId, { action: "banana" });
    expect(status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.error).toBe("invalid_action");
    const after = await getCitizen(server, citizenId);
    expect(after!.state.timeline.length).toBe(timelineBefore);
    expect(after!.state.timeline.some((e) => e.action === "banana")).toBe(false);
  });

  test("still accepts a known trigger action", async () => {
    const { status, json } = await postTrigger(server, citizenId, {
      action: "convert",
      memberId: "mem_trigger_probe",
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    const after = await getCitizen(server, citizenId);
    expect(after!.state.convertedMemberId).toBe("mem_trigger_probe");
  });
});
