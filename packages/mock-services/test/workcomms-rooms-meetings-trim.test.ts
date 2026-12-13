import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("work-comms rooms and meetings", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("trims ids, normalises privacy and keeps duration finite whole", async () => {
    const room = await post("/work-comms/v1/rooms", { name: "room1", privacy: " Private " });
    expect(room.status).toBe(200);
    expect(((await room.json()) as { privacy: string }).privacy).toBe("private");
    const got = await fetch(`${mock.url}/work-comms/v1/rooms/${encodeURIComponent(" room1 ")}`);
    expect(got.status).toBe(200);
    const meeting = await post("/work-comms/meetings", { title: "Intro", durationMinutes: 30.6, participants: [" maya ", "maya", ""], oppId: " opp1 " });
    expect(meeting.status).toBe(201);
    const m = (await meeting.json()) as { id: string; durationMinutes: number; participants: string[]; oppId: string };
    expect(m.durationMinutes).toBe(31);
    expect(m.participants).toEqual(["maya"]);
    expect(m.oppId).toBe("opp1");
    const rsvp = await post(`/work-comms/meetings/${encodeURIComponent(` ${m.id} `)}/rsvp`, { participant: "maya", status: "accepted" });
    expect(rsvp.status).toBe(200);
  });
});
