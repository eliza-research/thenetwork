import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;

const headers = {
  "content-type": "application/json",
  "x-mock-session": "runway-text-to-image",
};

async function createTask(path: string, body: Record<string, unknown>) {
  const response = await fetch(`${mock.url}/ops/runway/v1/${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; status: string };
}

async function fetchTask(id: string) {
  const response = await fetch(`${mock.url}/ops/runway/v1/tasks/${id}`, { headers });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; status: string; output: string[] };
}

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42 });
});

afterAll(async () => {
  await mock.stop(true);
});

describe("runway text_to_image", () => {
  it("creates a task that succeeds with one png output", async () => {
    const created = await createTask("text_to_image", {
      model: "gen4_image",
      promptText: "a cat on a roof",
      ratio: "1920:1080",
    });
    expect(created.status).toBe("PENDING");
    const task = await fetchTask(created.id);
    expect(task.status).toBe("SUCCEEDED");
    expect(task.output).toHaveLength(1);
    expect(task.output[0]).toMatch(/\.png$/);
    const asset = await fetch(task.output[0] as string, { headers });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("image/png");
  });

  it("honours outputCount with distinct png outputs", async () => {
    const created = await createTask("text_to_image", {
      model: "gen4_image",
      promptText: "three cats",
      ratio: "1920:1080",
      outputCount: 3,
    });
    const task = await fetchTask(created.id);
    expect(task.status).toBe("SUCCEEDED");
    expect(task.output).toHaveLength(3);
    expect(new Set(task.output).size).toBe(3);
    for (const url of task.output) {
      expect(url).toMatch(/\.png$/);
    }
  });

  it("keeps text_to_video as a single mp4 output", async () => {
    const created = await createTask("text_to_video", {
      model: "gen4.5",
      promptText: "a cat running",
      ratio: "1280:720",
      duration: 5,
    });
    expect(created.status).toBe("PENDING");
    const task = await fetchTask(created.id);
    expect(task.status).toBe("SUCCEEDED");
    expect(task.output).toHaveLength(1);
    expect(task.output[0]).toMatch(/\.mp4$/);
  });
});
