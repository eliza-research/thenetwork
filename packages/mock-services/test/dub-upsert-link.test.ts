import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

type DubLinkBody = {
  id: string;
  key: string;
  url: string;
  externalId: string | null;
  tags: { name: string }[];
};

let mock: Awaited<ReturnType<typeof startMockServices>>;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42 });
});

afterAll(async () => {
  await mock.close();
});

async function upsert(body: Record<string, unknown>): Promise<{ status: number; body: DubLinkBody }> {
  const res = await fetch(`${mock.baseUrl}/ops/dub/links/upsert`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as DubLinkBody };
}

describe("dub link upsert", () => {
  it("creates then updates the link for a url", async () => {
    const url = "https://ntwrk.party/upserted";
    const created = await upsert({ key: "qr-upsert", url });
    expect(created.status).toBe(200);
    expect(created.body.key).toBe("qr-upsert");
    expect(created.body.url).toBe(url);
    const updated = await upsert({ key: "qr-upsert", url, externalId: "campaign-1", tagNames: ["qr:upsert"] });
    expect(updated.status).toBe(200);
    expect(updated.body.id).toBe(created.body.id);
    expect(updated.body.externalId).toBe("campaign-1");
    expect(updated.body.tags.map((tag) => tag.name)).toEqual(["qr:upsert"]);
    const listRes = await fetch(`${mock.baseUrl}/ops/dub/links?key=qr-upsert`);
    const list = (await listRes.json()) as DubLinkBody[];
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(created.body.id);
    const renamed = await upsert({ key: "qr-upsert-2", url });
    expect(renamed.status).toBe(200);
    expect(renamed.body.id).toBe(created.body.id);
    expect(renamed.body.key).toBe("qr-upsert-2");
    const oldGo = await fetch(`${mock.baseUrl}/go/qr-upsert`, { redirect: "manual" });
    expect(oldGo.status).toBe(404);
    const newGo = await fetch(`${mock.baseUrl}/go/qr-upsert-2`, { redirect: "manual" });
    expect(newGo.status).toBe(302);
    expect(newGo.headers.get("location")).toBe(url);
    const conflict = await upsert({ key: "qr-upsert-2", url: "https://ntwrk.party/other" });
    expect(conflict.status).toBe(409);
    const stillGo = await fetch(`${mock.baseUrl}/go/qr-upsert-2`, { redirect: "manual" });
    expect(stillGo.status).toBe(302);
    expect(stillGo.headers.get("location")).toBe(url);
    const missing = await upsert({ key: "qr-no-url" });
    expect(missing.status).toBe(400);
  });
});
