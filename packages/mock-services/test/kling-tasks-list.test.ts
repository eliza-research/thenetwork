import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
let textIds: string[] = [];
let imageId = "";

const headers = {
  "content-type": "application/json",
  "x-mock-session": "kling-tasks-list",
};

async function createTask(kind: "text2video" | "image2video", prompt: string): Promise<string> {
  const response = await fetch(`${mock.url}/ops/kling/v1/videos/${kind}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt, image_url: "https://example.com/input.png" }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data?: { task_id?: string };
    task_id?: string;
  };
  const id = body.data?.task_id ?? body.task_id;
  expect(typeof id).toBe("string");
  return id as string;
}

async function listTasks(kind: "text2video" | "image2video", query = "") {
  const response = await fetch(`${mock.url}/ops/kling/v1/videos/${kind}${query}`, {
    headers,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    code: number;
    message: string;
    data: Array<{
      task_id: string;
      task_status: string;
      task_result: { videos: Array<{ id: string; url: string }> };
    }>;
  };
}

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42 });
  for (const prompt of ["alpha", "beta", "gamma"]) {
    textIds.push(await createTask("text2video", prompt));
  }
  imageId = await createTask("image2video", "delta");
});

afterAll(async () => {
  await mock.stop(true);
});

describe("kling tasks list", () => {
  it("lists created text2video tasks newest first", async () => {
    const body = await listTasks("text2video");
    expect(body.code).toBe(0);
    expect(body.message).toBe("SUCCEED");
    expect(body.data.map((task) => task.task_id)).toEqual([...textIds].reverse());
    for (const task of body.data) {
      expect(task.task_status).toBe("succeed");
      expect(task.task_result.videos).toHaveLength(1);
      expect(task.task_result.videos[0]?.url).toContain(task.task_id);
    }
  });

  it("honours pageNum and pageSize", async () => {
    const first = await listTasks("text2video", "?pageNum=1&pageSize=2");
    expect(first.data.map((task) => task.task_id)).toEqual([textIds[2], textIds[1]]);
    const second = await listTasks("text2video", "?pageNum=2&pageSize=2");
    expect(second.data.map((task) => task.task_id)).toEqual([textIds[0]]);
    const all = await listTasks("text2video", "?pageNum=1&pageSize=3");
    expect(all.data).toHaveLength(3);
  });

  it("keeps image2video tasks separate", async () => {
    const body = await listTasks("image2video");
    expect(body.code).toBe(0);
    expect(body.data.map((task) => task.task_id)).toEqual([imageId]);
  });
});
