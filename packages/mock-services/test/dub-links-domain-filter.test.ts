import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";
import type { MockServicesHandle } from "../src/index.js";

let handle: MockServicesHandle;
const headers = {
  "content-type": "application/json",
  "x-mock-session": "dub-domain-filter",
};

beforeAll(async () => {
  handle = await startMockServices({ port: 0, seed: 42 });
});

afterAll(async () => {
  await handle.close();
});

async function createLink(key: string, domain: string): Promise<void> {
  const res = await fetch(`${handle.url}/ops/dub/links`, {
    method: "POST",
    headers,
    body: JSON.stringify({ domain, key, url: `https://example.com/${key}` }),
  });
  expect(res.status).toBe(201);
}

async function listKeys(query = ""): Promise<string[]> {
  const res = await fetch(`${handle.url}/ops/dub/links${query}`, { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { links: Array<{ key: string }> };
  return body.links.map((link) => link.key);
}

describe("Dub links domain filter", () => {
  it("returns only links on the requested domain", async () => {
    await createLink("domain-a", "go.example.com");
    await createLink("domain-b", "go.other.example.com");
    await createLink("domain-c", "go.example.com");

    await expect(listKeys("?domain=go.example.com")).resolves.toEqual([
      "domain-a",
      "domain-c",
    ]);
    await expect(listKeys("?domain=missing.example.com")).resolves.toEqual([]);
    await expect(listKeys()).resolves.toEqual(
      expect.arrayContaining(["domain-a", "domain-b", "domain-c"]),
    );
  });
});
