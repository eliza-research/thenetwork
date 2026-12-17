import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";
import type { MockServicesHandle } from "../src/index.js";

let handle: MockServicesHandle;
const headers = {
  "content-type": "application/json",
  "x-mock-session": "discord-channel-messages-paging",
};
const channelPath = "/social/discord/api/v10/channels/ch1513b/messages";
const ids: string[] = [];

beforeAll(async () => {
  handle = await startMockServices({ port: 0, seed: 42 });
  for (const content of ["m1", "m2", "m3"]) {
    const res = await fetch(`${handle.url}${channelPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    ids.push(body.id);
  }
});

afterAll(async () => {
  await handle.close();
});

async function listIds(query = ""): Promise<string[]> {
  const res = await fetch(`${handle.url}${channelPath}${query}`, { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Array<{ id: string }>;
  return body.map((msg) => msg.id);
}

describe("Discord channel messages paging", () => {
  it("returns newest first and honors limit", async () => {
    const [m1, m2, m3] = ids;
    await expect(listIds()).resolves.toEqual([m3, m2, m1]);
    await expect(listIds("?limit=2")).resolves.toEqual([m3, m2]);
  });

  it("honors before, after and around cursors", async () => {
    const [m1, m2, m3] = ids;
    await expect(listIds(`?limit=2&before=${m2}`)).resolves.toEqual([m1]);
    await expect(listIds(`?limit=2&after=${m2}`)).resolves.toEqual([m3]);
    await expect(listIds(`?limit=3&around=${m2}`)).resolves.toEqual([m3, m2, m1]);
    await expect(listIds("?before=unknown")).resolves.toEqual([]);
  });

  it("rejects mutually exclusive cursors", async () => {
    const [, m2] = ids;
    const res = await fetch(`${handle.url}${channelPath}?before=${m2}&after=${m2}`, {
      headers,
    });
    expect(res.status).toBe(400);
  });
});
