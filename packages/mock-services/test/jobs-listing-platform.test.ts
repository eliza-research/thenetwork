import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesHandle } from "../src/index.ts";

let handle: MockServicesHandle;
let base: string;
beforeAll(async () => {
  handle = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 11, 6, 12, 0, 0) });
  base = handle.url;
  await fetch(`${base}/_mock/reset`, { method: "POST" });
});
afterAll(async () => {
  await handle.close();
});

async function post(path: string, body: unknown): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await res.text();
  return res.status;
}

describe("jobs listing platform", () => {
  it("refuses TaskRabbit tasks for missing or wrong-platform listings", async () => {
    const taskers = (await (await fetch(`${base}/jobs/taskrabbit/taskers?city=nyc`)).json()).taskers as Array<{ id: string }>;
    const pros = (await (await fetch(`${base}/jobs/thumbtack/pros?city=nyc`)).json()).pros as Array<{ id: string }>;
    expect(taskers.length).toBeGreaterThan(0);
    expect(pros.length).toBeGreaterThan(0);
    expect(await post("/jobs/taskrabbit/tasks", { taskerId: "missing-tasker" })).toBe(404);
    expect(await post("/jobs/taskrabbit/tasks", { taskerId: pros[0]!.id })).toBe(404);
    expect(await post("/jobs/taskrabbit/tasks", { taskerId: taskers[0]!.id })).toBe(201);
  });
  it("refuses Thumbtack quotes for missing or wrong-platform listings", async () => {
    const taskers = (await (await fetch(`${base}/jobs/taskrabbit/taskers?city=nyc`)).json()).taskers as Array<{ id: string }>;
    const pros = (await (await fetch(`${base}/jobs/thumbtack/pros?city=nyc`)).json()).pros as Array<{ id: string }>;
    expect(await post("/jobs/thumbtack/quotes", { proId: "missing-pro" })).toBe(404);
    expect(await post("/jobs/thumbtack/quotes", { proId: taskers[0]!.id })).toBe(404);
    expect(await post("/jobs/thumbtack/quotes", { proId: pros[0]!.id })).toBe(201);
  });
});
